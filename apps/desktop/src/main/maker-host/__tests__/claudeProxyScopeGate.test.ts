import { BUNDLED_CATALOG, buildUserProvider, providerPresetOAuth } from '@cindy/model-providers';
import { localizeSubscriptionAccountError } from '@cindy/maker-shared/error-redaction';
import { setActiveCatalog, setCustomProviders } from '../active-catalog';

import { createServer, type IncomingHttpHeaders } from 'node:http';
import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
  piGatewayRequestAgent,
  setClaudeProxyGatewayKeyReader,
  setClaudeProxyOwnerBoundaryPendingChecker,
  setClaudeProxyOwnerScopeKeyReader,
  setClaudeProxySessionIdResolver,
} from '../anthropic-compat-proxy-host';
import { setSessionProvider, clearSessionProvider } from '../session-provider-store';
import { registerSessionSubscriptionAccount } from '../../subscription-accounts/session';
import {
  readClaudeSessionRoute,
  resetClaudeSessionRouteRegistryForTest,
} from '../claude-session-route-registry';
import { setOAuthTokenReader, setPendingCredentialSwitchReader, setProviderOAuthTokenReader } from '../provider-route';
import {
  authenticatePiProxySession,
  registerPiProxySession,
  resetPiProxySessionsForTest,
} from '../pi-proxy-session-auth';

describe('Pi Gateway request front door', () => {
  it.each([
    ['/v1/messages', 'claude-code'],
    ['/v1/responses', 'codex'],
    ['/v1/chat/completions', 'codex'],
    ['/v1beta/models/gemini-3.6-flash:streamGenerateContent', 'codex'],
  ] as const)('routes %s through the Gateway %s credential surface', (url, agent) => {
    expect(piGatewayRequestAgent(url)).toBe(agent);
  });
});

const SESSION_HEADER = { 'x-claude-code-session-id': 'sdk-grok' };

function ctxWith(headers: Record<string, string>, url = '/v1/messages') {
  return { reqId: 1, method: 'POST', url, headers } as never;
}

describe('cc routingTransform — xAI 会话的辅助请求回落默认路由 (issue #886)', () => {
  let gatewayKey: string | null;

  beforeEach(() => {
    resetClaudeSessionRouteRegistryForTest();
    gatewayKey = 'sk-gw';
    setClaudeProxyGatewayKeyReader(() => gatewayKey);
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-grok' ? 'sess-grok' : null));
    setSessionProvider('sess-grok', 'xai');
    setPendingCredentialSwitchReader(() => undefined);
  });

  afterEach(() => {
    clearSessionProvider('sess-grok');
    setPendingCredentialSwitchReader(() => undefined);
    setClaudeProxyOwnerBoundaryPendingChecker(() => false);
    setClaudeProxyOwnerScopeKeyReader(() => '');
  });

  it('订阅直连目标也在进入 bridge 前拦截 pending switch', async () => {
    setPendingCredentialSwitchReader(() => ({
      model: 'chatgpt/gpt-5.5',
      providerId: 'openai',
      previousModel: 'claude-opus-4-8',
    }));
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'chatgpt/gpt-5.5' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(503, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'provider_switch_pending' },
    });
  });

  it('claude-haiku 分类器请求(oauth-spawn)→ 换网关 key,不去 api.x.ai', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(decision).toEqual({
      headerOverride: { 'x-api-key': 'sk-gw', authorization: 'Bearer sk-gw' },
    });
  });

  it('claude-haiku 分类器请求(gateway-spawn 带 x-api-key)→ passthrough 走默认网关', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': 'sk-frozen' }),
    );
    expect(decision).toBeNull();
  });

  it('claude-haiku 分类器请求(provider-oauth spawn 带占位 x-api-key)→ 换网关 key,不 passthrough (#831)', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': 'xdt-provider-auth-placeholder-key' }),
    );
    expect(decision).toEqual({
      headerOverride: { 'x-api-key': 'sk-gw', authorization: 'Bearer sk-gw' },
    });
  });

  it('占位 x-api-key 且无网关 key → 维持 passthrough(与改动前行为一致,上游 401)', async () => {
    gatewayKey = null;
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': 'xdt-provider-auth-placeholder-key' }),
    );
    expect(decision).toBeNull();
  });

  it('无任何 Cindy 凭证的 claude-* 请求本地拒绝,绝不带着订阅凭证转发到 Anthropic', async () => {
    gatewayKey = null;
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    ));
    expect(decision).not.toHaveProperty('upstreamOverride');
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'anthropic_subscription_cli_only' },
    });
  });

  it('显式 Claude 订阅会话的请求到了 proxy 也本地拒绝(订阅只由 CLI 直连)', async () => {
    setSessionProvider('sess-grok', 'anthropic');
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(transform(
      { model: 'claude-opus-4-8' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    ));
    expect(decision).not.toHaveProperty('upstreamOverride');
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'anthropic_subscription_cli_only' },
    });
  });

  it('网关 key 在时的 claude-* 默认路由不受影响:照常换网关 key', async () => {
    const transform = createModelRoutingTransform();
    const decision = await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(decision).toEqual({
      headerOverride: { 'x-api-key': 'sk-gw', authorization: 'Bearer sk-gw' },
    });
  });

  it('显式选了供应商的会话,② 段回落不写入计费路由观察表(registry 只记默认路由会话)', async () => {
    const transform = createModelRoutingTransform();
    await transform(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(readClaudeSessionRoute('sess-grok')).toBeNull();
  });

  it('未选供应商的会话行为不变:② 段照常记录默认路由(no-break)', async () => {
    clearSessionProvider('sess-grok');
    const transform = createModelRoutingTransform();
    await transform(
      { model: 'claude-opus-4-8[1m]' },
      ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
    );
    expect(readClaudeSessionRoute('sess-grok')).toBe('gateway');
  });

  it('裸 grok-4.6 不 fail-open 进默认网关,改走订阅桥或拒绝', async () => {
    clearSessionProvider('sess-grok');
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(
      transform(
        { model: 'grok-4.6' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    expect(decision?.localHandler).toEqual(expect.any(Function));
    expect(decision).not.toEqual(expect.objectContaining({
      headerOverride: expect.anything(),
    }));
  });

  it('内置 gemini 会话上的裸 grok-4.6 也拒绝进 SuperGrok,不靠 ID 白名单', async () => {
    setSessionProvider('sess-grok', 'gemini');
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(
      transform(
        { model: 'grok-4.6' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'exclusive_xai_route_required' },
    });
  });

  it('内置 anthropic 会话上的裸 grok-4.6 拒绝进 SuperGrok,避免来源与记账分叉', async () => {
    setSessionProvider('sess-grok', 'anthropic');
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(
      transform(
        { model: 'grok-4.6' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'exclusive_xai_route_required' },
    });
  });

  it('显式自定义供应商的裸 grok-4.6 不被 SuperGrok bridge 改写成 xai/', async () => {
    setSessionProvider('sess-grok', 'my-litellm');
    const transform = createModelRoutingTransform();
    const parsedBody = { model: 'grok-4.6' };
    const decision = await Promise.resolve(
      transform(
        parsedBody,
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({
      parsedBody,
      res: { writeHead, end },
    } as never);
    expect(parsedBody.model).toBe('grok-4.6');
    expect(parsedBody.model.startsWith('xai/')).toBe(false);
  });

  it('网关风格 x-ai/grok-4.6 仍走默认路由(不是 SuperGrok 独占户口)', async () => {
    clearSessionProvider('sess-grok');
    const transform = createModelRoutingTransform();
    const decision = await Promise.resolve(
      transform(
        { model: 'x-ai/grok-4.6' },
        ctxWith({ ...SESSION_HEADER, authorization: 'Bearer sk-ant-oat01' }),
      ),
    );
    expect(decision).toEqual({
      headerOverride: { 'x-api-key': 'sk-gw', authorization: 'Bearer sk-gw' },
    });
  });
});

describe('cc routingTransform — owner boundary 不得把占位 key fail-open 到 LiteLLM', () => {
  const PLACEHOLDER = 'xdt-provider-auth-placeholder-key';
  const throwingResolver = () => {
    throw new Error('[PRECONDITION_FAILED] App session is switching; retry after the owner boundary settles.');
  };

  let gatewayKey: string | null;

  beforeEach(() => {
    resetClaudeSessionRouteRegistryForTest();
    gatewayKey = 'sk-gw';
    setClaudeProxyGatewayKeyReader(() => gatewayKey);
    setClaudeProxySessionIdResolver(throwingResolver);
    setClaudeProxyOwnerBoundaryPendingChecker(() => false);
    setClaudeProxyOwnerScopeKeyReader(() => '');
    setPendingCredentialSwitchReader(() => undefined);
  });

  afterEach(() => {
    setClaudeProxyOwnerBoundaryPendingChecker(() => false);
    setClaudeProxyOwnerScopeKeyReader(() => '');
    setPendingCredentialSwitchReader(() => undefined);
    resetPiProxySessionsForTest();
  });

  async function invokeLocalHandler(decision: Awaited<ReturnType<ReturnType<typeof createModelRoutingTransform>>>) {
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end, headersSent: false } } as never);
    return { writeHead, end };
  }

  it('resolver 抛 PRECONDITION_FAILED 时 xai/grok-4.6 仍走订阅桥/拒绝,不 passthrough', async () => {
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'xai/grok-4.6' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    expect(decision?.localHandler).toEqual(expect.any(Function));
    expect(decision).not.toEqual(expect.objectContaining({
      headerOverride: expect.anything(),
    }));
  });

  it('boundary pending + 占位 key + 非订阅模型 → 503 Retry-After,不是 null', async () => {
    gatewayKey = null;
    setClaudeProxyOwnerBoundaryPendingChecker(() => true);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'claude-haiku-4-5-20251001' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    expect(decision).not.toBeNull();
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('boundary pending + 占位 key + 无 body(GET) → 503,不打默认上游', async () => {
    gatewayKey = null;
    setClaudeProxyOwnerBoundaryPendingChecker(() => true);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        undefined,
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }, '/v1/models'),
      ),
    );
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('boundary pending 时订阅前缀模型也 503,不把旧 owner 的 OAuth 打到 SuperGrok', async () => {
    gatewayKey = null;
    setClaudeProxyOwnerBoundaryPendingChecker(() => true);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'xai/grok-4.6' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('boundary pending 时 chatgpt/ 前缀同样 503,不读旧 owner 的 Codex OAuth', async () => {
    gatewayKey = null;
    setClaudeProxyOwnerBoundaryPendingChecker(() => true);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'chatgpt/gpt-5.5' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('boundary pending 时 PI 原生 xai 转发也 503,不读旧 owner 的 Grok OAuth', async () => {
    gatewayKey = null;
    setClaudeProxyOwnerBoundaryPendingChecker(() => true);
    registerPiProxySession('sess-pi', 'session-secret', () => 'xai');
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'grok-4.6' },
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': 'xai',
          'x-api-key': PLACEHOLDER,
        }),
      ),
    );
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('finalize 之后、localHandler 调用前才 pending → 503,不读旧 owner OAuth', async () => {
    setClaudeProxySessionIdResolver(() => null);
    gatewayKey = null;
    let pending = false;
    setClaudeProxyOwnerBoundaryPendingChecker(() => pending);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'xai/grok-4.6' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    expect(decision?.localHandler).toEqual(expect.any(Function));
    pending = true;
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('finalize 之后 owner scope 变了但 pending 仍 false → 503,不读旧 owner OAuth', async () => {
    setClaudeProxySessionIdResolver(() => null);
    gatewayKey = null;
    let scopeKey = 'cloud:owner-a:1';
    setClaudeProxyOwnerBoundaryPendingChecker(() => false);
    setClaudeProxyOwnerScopeKeyReader(() => scopeKey);
    const decision = await Promise.resolve(
      createModelRoutingTransform()(
        { model: 'xai/grok-4.6' },
        ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
      ),
    );
    expect(decision?.localHandler).toEqual(expect.any(Function));
    scopeKey = 'cloud:owner-b:2';
    const { writeHead, end } = await invokeLocalHandler(decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.objectContaining({
      'retry-after': '1',
    }));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'owner_boundary_pending' },
    });
  });

  it('resolver 抛错时即使有网关 key 也本地拒绝,不猜测请求归属 (#3631)', async () => {
    const decision = createModelRoutingTransform()(
      { model: 'claude-haiku-4-5-20251001' },
      ctxWith({ ...SESSION_HEADER, 'x-api-key': PLACEHOLDER }),
    );
    const { writeHead, end } = await invokeLocalHandler(await decision);
    expect(writeHead).toHaveBeenCalledWith(503, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'routing_temporarily_unavailable' },
    });
  });
});

async function expectLocalPiRefusal(decision: unknown, tokenReader: ReturnType<typeof vi.fn>): Promise<void> {
  const resolved = await Promise.resolve(decision) as {
    localHandler?: (args: { res: unknown }) => Promise<void>;
    upstreamOverride?: string;
    headerOverride?: Record<string, string>;
  } | null;
  expect(resolved?.localHandler).toEqual(expect.any(Function));
  expect(resolved?.upstreamOverride).toBeUndefined();
  expect(JSON.stringify(resolved?.headerOverride ?? {})).not.toContain('pi-claude-token');
  let status = 0;
  await resolved?.localHandler?.({ res: { writeHead: (code: number) => { status = code; }, end: () => {} } });
  expect(status).toBeGreaterThanOrEqual(400);
  expect(tokenReader).not.toHaveBeenCalledWith('anthropic', 'pi', expect.anything());
  expect(tokenReader).not.toHaveBeenCalledWith('anthropic', 'pi');
}

describe('Claude Code task whose added subscription account was deleted while it runs', () => {
  const headers = { 'x-claude-code-session-id': 'sdk-removed' };
  const decide = (model: string) => Promise.resolve(createModelRoutingTransform()({ model }, ctxWith(headers)));
  const added = (kind: 'xai' | 'openai') => {
    const base = BUNDLED_CATALOG.providers.find(provider => provider.id === kind)!;
    return { ...base, id: `${kind}-added`, source: 'user' as const, auth: { ...base.auth, native: kind === 'xai' ? 'xai' as const : 'codex' as const } };
  };
  const listed = (kind: 'xai' | 'openai') =>
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, added(kind)] });
  const answer = async (decision: Awaited<ReturnType<typeof decide>>) => {
    const writeHead = vi.fn(), end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end, headersSent: false } } as never);
    return { status: writeHead.mock.calls[0]?.[0], error: JSON.parse(end.mock.calls[0]?.[0] ?? '{}').error };
  };

  beforeEach(() => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setClaudeProxyOwnerBoundaryPendingChecker(() => false);
    setClaudeProxyOwnerScopeKeyReader(() => 'owner');
    setClaudeProxySessionIdResolver(() => 'running-task');
  });
  afterEach(() => {
    setClaudeProxySessionIdResolver(() => null);
    setClaudeProxyOwnerScopeKeyReader(() => '');
    clearSessionProvider('running-task');
    setActiveCatalog(BUNDLED_CATALOG);
  });

  it.each([
    ['xai', 'xai/grok-4.6'],
    ['openai', 'chatgpt/gpt-5.4'],
  ] as const)('is refused once for an added %s account (%s) instead of using the main account', async (kind, model) => {
    listed(kind);
    setSessionProvider('running-task', added(kind).id);
    setActiveCatalog(BUNDLED_CATALOG);

    const { status, error } = await answer(await decide(model));

    expect(status).toBe(403);
    expect(error.code).toBe('subscription_account_unavailable');
    expect(localizeSubscriptionAccountError(`API Error: 403 ${error.message}`, key => key)).toBe('chat.subscriptionAccountError.unavailable');
  });

  it('leaves a task on an API connection that is briefly missing from the list retryable', async () => {
    setSessionProvider('running-task', 'my-api-connection');

    expect((await answer(await decide('grok-4.6'))).status).toBe(503);
  });

  it('keeps serving a ChatGPT task that still holds its own account', async () => {
    listed('openai');
    setSessionProvider('running-task', 'openai-added');
    const used: string[] = [];
    const release = registerSessionSubscriptionAccount('running-task', {
      id: 'second', configDir: '/tmp/second', assertCurrent: () => { used.push('second'); },
      readState: async () => ({ authenticated: true }),
      readCodexTokens: async () => ({ accessToken: 'second', chatgptAccountId: 'second' }),
    });
    setActiveCatalog(BUNDLED_CATALOG);
    used.length = 0;
    try {
      expect((await decide('chatgpt/gpt-5.4'))?.localHandler).toEqual(expect.any(Function));
      expect(used).toContain('second');
    } finally {
      release();
    }
  });
});

describe('pi routingTransform — xdt session header selects the Pi provider route', () => {
  afterEach(() => {
    clearSessionProvider('sess-pi');
    setProviderOAuthTokenReader(() => null);
    resetPiProxySessionsForTest();
  });

  it('an old disposer cannot remove a replacement registration with the same stable token', () => {
    const disposeOld = registerPiProxySession('sess-pi', 'stable-secret');
    const disposeReplacement = registerPiProxySession('sess-pi', 'stable-secret');

    disposeOld();
    expect(authenticatePiProxySession('sess-pi', 'stable-secret')).toBe(true);

    disposeReplacement();
    expect(authenticatePiProxySession('sess-pi', 'stable-secret')).toBe(false);
  });

  it('never forwards a Pi request pinned to the Claude subscription upstream', async () => {
    const placeholder = 'sk-ant-oat01';
    const received: string[] = [];
    const upstream = createServer(async (req, res) => {
      received.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    let proxy: ProxyHandle | undefined;
    const tokenReader = vi.fn(() => 'pi-claude-token');
    try {
      await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const address = upstream.address();
      if (!address || typeof address === 'string') throw new Error('Missing test upstream address');
      setSessionProvider('sess-pi', 'anthropic');
      setProviderOAuthTokenReader(tokenReader);
      registerPiProxySession('sess-pi', 'session-secret', () => 'anthropic');
      proxy = await createAnthropicCompatProxy({
        upstream: `http://127.0.0.1:${address.port}`,
        routingTransform: createModelRoutingTransform(),
      });
      const response = await fetch(`${proxy.url}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${placeholder}`,
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': 'anthropic',
        },
        body: JSON.stringify({ model: 'claude-opus-5', messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }),
        signal: AbortSignal.timeout(5_000),
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      await response.text();
      expect(received).toEqual([]);
      expect(tokenReader).not.toHaveBeenCalled();
    } finally {
      await proxy?.dispose();
      await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('refuses an Anthropic Pi request locally instead of injecting host OAuth', async () => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setSessionProvider('sess-pi', 'anthropic');
    const tokenReader = vi.fn(() => Promise.resolve('pi-claude-token'));
    setProviderOAuthTokenReader(tokenReader);
    registerPiProxySession('sess-pi', 'session-secret', () => 'anthropic');
    const decision = createModelRoutingTransform()(
      { model: 'claude-opus-5' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
        'x-cindy-pi-provider-id': 'anthropic',
        'x-api-key': 'cindy-pi-provider-auth-placeholder',
      }),
    );
    await expectLocalPiRefusal(decision, tokenReader);
  });

  it.each([
    ['sk-gw'],
    [null],
  ])(
    'refuses an Anthropic-pinned Pi request with no explicit session source instead of falling back (gateway key %s)',
    async (gatewayKey) => {
      setClaudeProxyGatewayKeyReader(() => gatewayKey);
      const tokenReader = vi.fn(() => Promise.resolve('pi-claude-token'));
      setProviderOAuthTokenReader(tokenReader);
      registerPiProxySession('sess-pi', 'session-secret', () => 'anthropic');
      const decision = createModelRoutingTransform()(
        { model: 'claude-opus-5' },
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': 'anthropic',
          authorization: 'Bearer sk-ant-oat01',
        }),
      );
      await expectLocalPiRefusal(decision, tokenReader);
    },
  );

  it.each([
    ['/v1/messages', { 'x-api-key': 'sk-gw', authorization: 'Bearer sk-gw' }],
    ['/v1/responses', { authorization: 'Bearer sk-gw' }],
    ['/v1/chat/completions', { authorization: 'Bearer sk-gw' }],
    ['/v1beta/models/google/gemini-3.6-flash:streamGenerateContent', { authorization: 'Bearer sk-gw' }],
  ] as const)(
    'routes a cindy Gateway Pi request on %s through the matching Claude/Codex surface',
    async (url, headerOverride) => {
      setClaudeProxyGatewayKeyReader(() => 'sk-gw');
      setSessionProvider('sess-pi', 'xd');
      registerPiProxySession('sess-pi', 'gateway-session-secret', () => null);
      const decision = createModelRoutingTransform()(
        { model: 'gateway-model' },
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'gateway-session-secret',
          ...(url.includes('/v1beta/')
            ? { 'x-goog-api-key': 'cindy-pi-provider-auth-placeholder' }
            : {}),
        }, url),
      );

      await expect(Promise.resolve(decision)).resolves.toEqual({
        headerOverride,
        headerDelete: [
          ...(url.includes('/v1beta/') ? ['x-goog-api-key'] : []),
          'x-cindy-pi-session-id',
          'x-cindy-pi-session-token',
          'x-cindy-pi-provider-id',
        ],
      });
    },
  );

  it('strips Google placeholder auth even when the live Gateway key is temporarily unavailable', async () => {
    setClaudeProxyGatewayKeyReader(() => null);
    setSessionProvider('sess-pi', 'xd');
    registerPiProxySession('sess-pi', 'gateway-session-secret', () => null);
    const decision = createModelRoutingTransform()(
      { model: 'google/gemini-3.6-flash' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'gateway-session-secret',
        'x-goog-api-key': 'stale-gateway-key',
      }, '/v1beta/models/google/gemini-3.6-flash:streamGenerateContent'),
    );

    await expect(Promise.resolve(decision)).resolves.toEqual({
      headerDelete: [
        'x-goog-api-key',
        'x-cindy-pi-session-id',
        'x-cindy-pi-session-token',
        'x-cindy-pi-provider-id',
      ],
    });
  });

  it('routes a provider-null cindy Subagent by its API instead of inheriting the Anthropic parent', async () => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setSessionProvider('sess-pi', 'anthropic');
    registerPiProxySession(
      'sess-pi',
      'gateway-subagent-secret',
      () => null,
      { scope: 'subagent-route' },
    );
    const decision = createModelRoutingTransform()(
      { model: 'moonshotai/kimi-k3' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'gateway-subagent-secret',
      }, '/v1/chat/completions'),
    );

    await expect(Promise.resolve(decision)).resolves.toEqual({
      headerOverride: { authorization: 'Bearer sk-gw' },
      headerDelete: [
        'x-cindy-pi-session-id',
        'x-cindy-pi-session-token',
        'x-cindy-pi-provider-id',
      ],
    });
  });

  it('refuses an Anthropic-pinned Subagent instead of using the OpenAI parent route', async () => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setSessionProvider('sess-pi', 'openai');
    const tokenReader = vi.fn(() => Promise.resolve('pi-claude-token'));
    setProviderOAuthTokenReader(tokenReader);
    registerPiProxySession(
      'sess-pi',
      'anthropic-subagent-secret',
      () => 'anthropic',
      { scope: 'subagent-route' },
    );
    const decision = createModelRoutingTransform()(
      { model: 'claude-fable-5' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'anthropic-subagent-secret',
        'x-cindy-pi-provider-id': 'anthropic',
        'x-api-key': 'cindy-pi-provider-auth-placeholder',
      }),
    );
    await expectLocalPiRefusal(decision, tokenReader);
  });

  it.each([
    ['openai', '/codex/responses'],
    ['xai', '/v1/responses'],
    ['xai', '/v1/chat/completions'],
  ] as const)('routes native %s PI requests to a local raw forwarder at %s', async (providerId, url) => {
    setSessionProvider('sess-pi', providerId);
    registerPiProxySession('sess-pi', 'session-secret', () => providerId);
    const decision = await createModelRoutingTransform()(
      undefined,
      ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': providerId,
      }, url),
    );

    expect(decision).toEqual({ localHandler: expect.any(Function) });
  });

  it('allows a provider-pinned Subagent token to cross the parent session route only for its provider', async () => {
    setSessionProvider('sess-pi', 'openai');
    registerPiProxySession('sess-pi', 'root-session-secret', () => 'openai');
    registerPiProxySession(
      'sess-pi',
      'xai-subagent-secret',
      () => 'xai',
      { scope: 'subagent-route' },
    );

    const allowed = await createModelRoutingTransform()(
      undefined,
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'xai-subagent-secret',
        'x-cindy-pi-provider-id': 'xai',
      }, '/v1/responses'),
    );
    expect(allowed).toEqual({ localHandler: expect.any(Function) });

    const rejected = await createModelRoutingTransform()(
      undefined,
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'xai-subagent-secret',
        'x-cindy-pi-provider-id': 'openai',
      }, '/codex/responses'),
    );
    const response = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body: string) { this.body = body; },
    };
    await rejected?.localHandler?.({ res: response } as never);
    expect(response.status).toBe(403);
    expect(response.body).toContain('pi_provider_mismatch');
  });

  it.each([
    ['openai', '/codex/responses'],
    ['xai', '/v1/responses'],
  ] as const)('trusts the host-resolved implicit %s PI source when persistence is empty', async (providerId, url) => {
    clearSessionProvider('sess-pi');
    registerPiProxySession('sess-pi', 'session-secret', () => providerId);
    const decision = await createModelRoutingTransform()(
      undefined,
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
        'x-cindy-pi-provider-id': providerId,
      }, url),
    );

    expect(decision).toEqual({ localHandler: expect.any(Function) });
  });

  it.each([
    ['openai', 'xai', '/v1/responses'],
    ['xai', 'openai', '/codex/responses'],
  ] as const)(
    'rejects a stale %s header after the host re-pins the PI session to %s',
    async (staleHeader, pinnedProvider, url) => {
      setSessionProvider('sess-pi', pinnedProvider);
      registerPiProxySession('sess-pi', 'session-secret', () => pinnedProvider);
      const decision = await createModelRoutingTransform()(
        undefined,
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': staleHeader,
        }, url),
      );
      const response = {
        status: 0,
        body: '',
        writeHead(status: number) { this.status = status; },
        end(body: string) { this.body = body; },
      };

      await decision?.localHandler?.({ res: response } as never);

      expect(response.status).toBe(403);
      expect(response.body).toContain('pi_provider_mismatch');
    },
  );

  it('rejects an implicit native header that differs from the host-resolved PI source', async () => {
    clearSessionProvider('sess-pi');
    registerPiProxySession('sess-pi', 'session-secret', () => 'xai');
    const decision = await createModelRoutingTransform()(
      undefined,
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
        'x-cindy-pi-provider-id': 'openai',
      }, '/codex/responses'),
    );
    const response = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body: string) { this.body = body; },
    };

    await decision?.localHandler?.({ res: response } as never);

    expect(response.status).toBe(403);
    expect(response.body).toContain('pi_provider_mismatch');
  });

  it('rejects a native provider header that does not match the Cindy session provider', async () => {
    setSessionProvider('sess-pi', 'anthropic');
    registerPiProxySession('sess-pi', 'session-secret', () => 'anthropic');
    const decision = await createModelRoutingTransform()(
      undefined,
      ctxWith({
          'x-cindy-pi-session-id': 'sess-pi',
          'x-cindy-pi-session-token': 'session-secret',
          'x-cindy-pi-provider-id': 'openai',
      }, '/codex/responses'),
    );
    const response = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body: string) { this.body = body; },
    };

    await decision?.localHandler?.({ res: response } as never);

    expect(response.status).toBe(403);
    expect(response.body).toContain('pi_provider_mismatch');
  });

  it('rejects a missing native provider header for an OpenAI PI session', async () => {
    setSessionProvider('sess-pi', 'openai');
    registerPiProxySession('sess-pi', 'session-secret', () => 'openai');
    const decision = await createModelRoutingTransform()(
      undefined,
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
      }, '/codex/responses'),
    );
    const response = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body: string) { this.body = body; },
    };

    await decision?.localHandler?.({ res: response } as never);

    expect(response.status).toBe(403);
    expect(response.body).toContain('pi_provider_mismatch');
  });

  it('routes a created OpenAI subscription pool PI session to the native subscription handler and rejects header mismatch', async () => {
    const openai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'openai')!;
    const poolId = 'openai-sub-12345678';
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        { ...openai, id: poolId, name: 'Work Codex', subscriptionPool: 'openai' },
      ],
    });
    try {
      setSessionProvider('sess-pi-pool', poolId);
      registerPiProxySession('sess-pi-pool', 'pool-secret', () => poolId);

      const allowed = await createModelRoutingTransform()(
        undefined,
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi-pool',
          'x-cindy-pi-session-token': 'pool-secret',
          'x-cindy-pi-provider-id': poolId,
        }, '/codex/responses'),
      );
      expect(allowed).toEqual({ localHandler: expect.any(Function) });

      const rejected = await createModelRoutingTransform()(
        undefined,
        ctxWith({
          'x-cindy-pi-session-id': 'sess-pi-pool',
          'x-cindy-pi-session-token': 'pool-secret',
          'x-cindy-pi-provider-id': 'openai',
        }, '/codex/responses'),
      );
      const response = {
        status: 0,
        body: '',
        writeHead(status: number) { this.status = status; },
        end(body: string) { this.body = body; },
      };
      await rejected?.localHandler?.({ res: response } as never);
      expect(response.status).toBe(403);
      expect(response.body).toContain('pi_provider_mismatch');
    } finally {
      clearSessionProvider('sess-pi-pool');
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('routes Claude Code ChatGPT requests on a created OpenAI pool through its bound subscription account', async () => {
    const openai = BUNDLED_CATALOG.providers.find((provider) => provider.id === 'openai')!;
    const poolId = 'openai-sub-12345678';
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        { ...openai, id: poolId, name: 'Work Codex', subscriptionPool: 'openai' },
      ],
    });
    setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-cc-pool' ? 'sess-cc-pool' : null));
    setSessionProvider('sess-cc-pool', poolId);
    const disposeAccount = registerSessionSubscriptionAccount('sess-cc-pool', {
      id: 'pool:openai:first',
      configDir: '/tmp/first',
      assertCurrent: () => {},
      readState: async () => ({ authenticated: true }),
      readCodexTokens: async () => ({ accessToken: 'pool-token', chatgptAccountId: 'acct-1' }),
    });
    try {
      const withAccount = await createModelRoutingTransform()(
        { model: 'chatgpt/gpt-6.3-astra' },
        ctxWith({ 'x-claude-code-session-id': 'sdk-cc-pool' }),
      );
      expect(withAccount).toEqual({ localHandler: expect.any(Function) });

      disposeAccount();
      const withoutAccount = await createModelRoutingTransform()(
        { model: 'chatgpt/gpt-6.3-astra' },
        ctxWith({ 'x-claude-code-session-id': 'sdk-cc-pool' }),
      );
      expect(withoutAccount?.localHandler).toBeUndefined();
    } finally {
      disposeAccount();
      setClaudeProxySessionIdResolver(() => null);
      clearSessionProvider('sess-cc-pool');
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('does not send an Anthropic-pinned PI request through the legacy prefix bridge', async () => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    setSessionProvider('sess-pi', 'anthropic');
    registerPiProxySession('sess-pi', 'session-secret', () => 'anthropic');
    const tokenReader = vi.fn(() => Promise.resolve('pi-claude-token'));
    setProviderOAuthTokenReader(tokenReader);
    const decision = createModelRoutingTransform()(
      { model: 'chatgpt/gpt-5.6-sol' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
        'x-cindy-pi-provider-id': 'anthropic',
        'x-api-key': 'cindy-pi-provider-auth-placeholder',
      }),
    );
    await expectLocalPiRefusal(decision, tokenReader);
  });

  it('rejects a forged session id before provider credentials can be selected', async () => {
    setSessionProvider('sess-pi', 'anthropic');
    registerPiProxySession('sess-pi', 'real-secret', () => 'anthropic');
    const decision = await createModelRoutingTransform()(
      { model: 'claude-opus-5' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'wrong-secret',
      }),
    );
    expect(decision).toEqual({ localHandler: expect.any(Function) });

    const response = {
      status: 0,
      body: '',
      writeHead(status: number) { this.status = status; },
      end(body: string) { this.body = body; },
    };
    await decision?.localHandler?.({ res: response } as never);
    expect(response.status).toBe(401);
    expect(response.body).toContain('invalid_pi_session_token');
  });

  it('Pi 裸 grok-4.6 且未绑 xAI 时拒绝默认网关,不让 LiteLLM 报 Invalid model name', async () => {
    setClaudeProxyGatewayKeyReader(() => 'sk-gw');
    registerPiProxySession('sess-pi', 'session-secret');
    const decision = await Promise.resolve(createModelRoutingTransform()(
      { model: 'grok-4.6' },
      ctxWith({
        'x-cindy-pi-session-id': 'sess-pi',
        'x-cindy-pi-session-token': 'session-secret',
        'x-api-key': 'cindy-pi-provider-auth-placeholder',
      }),
    ));
    const writeHead = vi.fn();
    const end = vi.fn();
    await decision?.localHandler?.({ res: { writeHead, end } } as never);
    expect(writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
      error: { code: 'exclusive_xai_route_required' },
    });
  });

  it('never forwards an orphaned internal Pi token header', async () => {
    const decision = await Promise.resolve(createModelRoutingTransform()(
      { model: 'claude-opus-5' },
      ctxWith({ 'x-cindy-pi-session-token': 'orphaned-secret' }),
    ));
    expect(decision).toMatchObject({
      headerDelete: [
        'x-cindy-pi-session-id',
        'x-cindy-pi-session-token',
        'x-cindy-pi-provider-id',
      ],
    });
    expect(decision?.headerOverride).not.toHaveProperty('x-cindy-pi-session-token');
  });
});


it.each([
  ['openai-chat', '/chat/completions', '/api/v1', { messages: [{ role: 'user', content: 'fixture' }] }],
  ['openai-responses', '/responses', '/api/v1', { input: 'fixture', store: false }],
  ['anthropic-messages', '/v1/messages', '/api', { messages: [{ role: 'user', content: 'fixture' }], max_tokens: 8 }],
] as const)('forwards OAuth Pi %s with its real supplier prefix and refreshed credentials', async (wireProtocol, requestPath, upstreamPrefix, input) => {
  const id = 'openrouter-oauth-test';
  const body = { model: 'google/gemini-test', ...input, stream: false };
  const received: Array<{ url: string; authorization: string | undefined; body: unknown }> = [];
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    received.push({ url: req.url!, authorization: req.headers.authorization, body: JSON.parse(raw) });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  let proxy: ProxyHandle | undefined;
  try {
    setCustomProviders([buildUserProvider({ id, name: 'OpenRouter', auth: { method: 'oauth', oauth: providerPresetOAuth('openrouter')! },
      runtimes: { pi: { baseUrl: `https://openrouter.ai${upstreamPrefix}`, wireProtocol, models: [{ id: body.model, name: body.model }] } },
    })]);
    setSessionProvider('sess-pi', id);
    registerPiProxySession('sess-pi', 'session-secret', () => id);
    let token = 'fixture-token-one';
    setOAuthTokenReader(provider => provider === id ? token : null);
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture address');
    const destination = `http://127.0.0.1:${address.port}`;
    const route = createModelRoutingTransform();
    proxy = await createAnthropicCompatProxy({ upstream: destination, routingTransform: async (payload, ctx) => {
      const decision = await route(payload, ctx);
      expect(decision?.upstreamOverride).toBe(`https://openrouter.ai${upstreamPrefix}`);
      expect(decision?.localHandler).toBeUndefined();
      return { ...decision, upstreamOverride: `${destination}${upstreamPrefix}` };
    } });
    for (const next of ['fixture-token-one', 'fixture-token-two']) {
      token = next;
      const response = await fetch(`${proxy.url}${requestPath}`, { method: 'POST', headers: {
        'content-type': 'application/json', authorization: 'Bearer placeholder',
        'x-cindy-pi-session-id': 'sess-pi', 'x-cindy-pi-session-token': 'session-secret', 'x-cindy-pi-provider-id': id,
      }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(200); await response.text();
    }
    expect(received).toEqual(['fixture-token-one', 'fixture-token-two'].map(token => ({
      url: `${upstreamPrefix}${requestPath}`, authorization: `Bearer ${token}`, body,
    })));
  } finally {
    await proxy?.dispose();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    setCustomProviders([]); clearSessionProvider('sess-pi'); resetPiProxySessionsForTest(); setOAuthTokenReader(() => null);
  }
});
