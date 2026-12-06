/**
 * 供应商分享受邀者任务独占的 Codex proxy：推理请求的模型必须由分享的供应商提供，请求必须属于
 * 登记过的受邀者会话；认不出会话时只有分享的是网关 / ChatGPT 订阅且鉴权形态一致才按默认路由直达，
 * 不做按模型的隐式推断。自定义供应商路径(冻结路由只有分享的那一个)与控制面请求照常。
 */
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

// Proxy routing does not perform standby-share cloud mutations. Keep this
// external writer outside the test process rather than booting the whole app.
vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => { throw new Error('Unexpected standby-share mutation in proxy test'); },
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: vi.fn(() => '/tmp/cindy-codex-guest-test'), getAppPath: vi.fn(() => process.cwd()) },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../logger.js', () => {
  const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { createLogger: () => logger, getLogLevel: () => 'info', getLogDir: () => '/tmp/cindy-codex-guest-test/logs' };
});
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

import { buildUserProvider } from '@cindy/model-providers';
import { standardSpeedRequest } from '@cindy/maker-core';
import type { ProxyOptions, RoutingDecision } from '@cindy/anthropic-compat-proxy';

import { getActiveCatalog, getActiveCatalogWithCodexModels, setCustomProviders, setDiscoveredCodexModels } from '../active-catalog';
import { createCodexProxyHost, type CodexProxyHostPorts } from '../codex-proxy-host';
import { createCodexGuestRoutingGuard, createModelRoutingTransform, registerComposed, registerReviewerRouteContext, unregister } from '../codex-proxy-host.desktop';
import { CODEX_CUSTOM_PROVIDER_ROUTE_ROOT, deriveCodexCustomProviderRoutes, isCodexCustomProviderNamespacePath, parseCodexCustomProviderPath } from '../codex-custom-provider-route';
import { captureGuestRequestUsage, guestProviderModelAllowed, registerGuestProviderRoute, resetGuestProviderRoutesForTest, setGuestProviderModelCatalogReader, type GuestRequestUsage } from '../guest-provider-route-store';
import { bindHostedSessionProvider, clearAllSessionProviders, clearSessionProvider, setSessionProvider } from '../session-provider-store';
import { setCustomProviderKeyReader } from '../provider-route';
import { createUsagePricingObserver } from '../model-usage-pricing';
import { decideProviderGroupFailure } from '../../provider-group/failurePolicy';
import { bindPoolExecutionRoute, registerSessionSubscriptionAccount } from '../../subscription-accounts/session';

function ctx(url: string, headers: Record<string, string> = {}, method = 'POST') {
  return { reqId: 1, method, url, headers } as never;
}

async function statusOf(input: RoutingDecision | null | undefined | Promise<RoutingDecision | null | undefined>): Promise<number | undefined> {
  const decision = await input;
  if (!decision?.localHandler) return undefined;
  let status: number | undefined;
  const res = { headersSent: false, writeHead: (code: number) => { status = code; return res; }, end: () => res };
  await decision.localHandler({ res } as never);
  return status;
}

describe('Codex proxy guard for shared-provider guests', () => {
  // Unit: a pool member on a different connection still uses the original
  // share's model grant. Single-provider guard tests cannot detect this crossing.
  it('keeps a pooled connection within its original live grant', async () => {
    let current = true;
    const guest = registerGuestProviderRoute('pooled-guest', 'openai', model => model === 'fixture-model');
    const release = bindPoolExecutionRoute('pooled-guest', { providerId: 'openai', connectionId: 'official-key',
      captureTurnRejection: () => undefined,
      assertCurrent() { if (!current) throw new Error('retired credential'); } });
    const guard = createCodexGuestRoutingGuard('official-key', 'env-key', 'pooled-guest');
    try {
      expect(await guestProviderModelAllowed('official-key', 'fixture-model', 'pooled-guest')).toBe(true);
      expect(await guestProviderModelAllowed('official-key', 'foreign-model', 'pooled-guest')).toBe(false);
      expect(await statusOf(guard({ model: 'fixture-model' }, ctx('/v1/responses')))).toBe(403);
      current = false;
      expect(await guestProviderModelAllowed('official-key', 'fixture-model', 'pooled-guest')).toBe(false);
    } finally {
      release();
      guest.release();
    }
  });

  // Unit: follow the real guest guard's HTTP refusal into the common group
  // policy. Earlier tests asserted only 403, missing the automatic relocation.
  it('keeps a rejected request outside the shared provider out of group failover', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'guest-session');
    // The registered guest session now belongs to another provider. This is
    // explicit scope evidence, unlike a missing model in the shared catalog.
    setSessionProvider('guest-session', 'other-b');
    const decision = await guard({ model: 'other-model' }, ctx('/responses', { 'thread-id': 'guest-thread' }));
    let status = 0;
    let body = '';
    await decision!.localHandler!({ res: {
      writeHead: (value: number) => { status = value; },
      end: (value: string) => { body = value; },
    } } as never);
    const error = JSON.parse(body).error;
    expect(status).toBe(403);
    expect(error.code).toBe('shared_provider_only');
    expect(error.message).toContain('[SHARED_PROVIDER_SCOPE_DENIED]');
    expect(body).not.toContain('other-model');
    expect(body).not.toContain('other-b');
    expect(decideProviderGroupFailure({ errorStatus: status, message: error.message }, 'run'))
      .toEqual({ action: 'stay', why: 'policy' });
  });

  // A missing MIME header must not drop the only token source in receipt mode.
  // The actual guest binding/receipt parser must also count a duplicate terminal
  // frame only once, and reject a response belonging to a replaced binding.
  it('meters an untyped Codex SSE response once and isolates replaced guest bindings', () => {
    const record = vi.fn();
    const binding = registerGuestProviderRoute('guest-session', 'shared-a', undefined, undefined, undefined, record);
    const receipt = captureGuestRequestUsage('guest-session', 'shared-model')!;
    const sink = createUsagePricingObserver('', receipt);
    const wire = 'event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response: {
      usage: { input_tokens: 120, output_tokens: 7, input_tokens_details: { cached_tokens: 100 } },
    } }) + '\n\n';
    for (const byte of Buffer.from(wire)) sink.onData?.(Buffer.from([byte]));
    expect(record).toHaveBeenCalledExactlyOnceWith({ model: 'shared-model', inputTokens: 20,
      outputTokens: 7, cacheReadTokens: 100, cacheCreateTokens: 0 });
    sink.onData?.(Buffer.from(wire));
    sink.onEnd?.();
    expect(record).toHaveBeenCalledTimes(1);
    const late = createUsagePricingObserver('', captureGuestRequestUsage('guest-session', 'shared-model')!);
    registerGuestProviderRoute('guest-session', 'shared-a', undefined, undefined, undefined, record);
    binding.release();
    late.onData?.(Buffer.from(wire));
    late.onEnd?.();
    expect(record).toHaveBeenCalledTimes(1);
  });
  it('returns an identifiable member-budget refusal and never meters unbound owner requests', async () => {
    const code = 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
    registerGuestProviderRoute('budget-guest', 'openai', () => false, () => true, () => ({ code, message: `[${code}] Choose another model.` }));
    const guard = createCodexGuestRoutingGuard('openai', 'oauth-bearer', 'budget-guest');
    const decision = await guard({ model: 'astra' }, ctx('/responses'));
    let body = '';
    let status = 0;
    await decision!.localHandler!({ res: { writeHead: (value: number) => { status = value; }, end: (value: string) => { body = value; } } } as never);
    expect(status).toBe(403);
    expect(JSON.parse(body).error.code).toBe(code);
    expect(captureGuestRequestUsage('owner-local', 'astra')).toBeUndefined();
  });
  beforeEach(() => {
    const provider = (id: string, model: string) => buildUserProvider({
      id,
      name: id,
      runtimes: { codex: { baseUrl: `https://${id}.example/v1`, wireProtocol: 'openai-responses', models: [{ id: model, name: model }] } },
    });
    setCustomProviders([provider('shared-a', 'shared-model'), provider('other-b', 'other-model')]);
    registerGuestProviderRoute('guest-session', 'shared-a');
    registerComposed('guest-session', 'guest-thread', 'prompt');
  });

  afterEach(() => {
    unregister('guest-session');
    unregister('owner-session');
    unregister('local-session');
    resetGuestProviderRoutesForTest();
    clearAllSessionProviders();
    setCustomProviders([]);
    setCustomProviderKeyReader(() => null);
    setDiscoveredCodexModels([]);
  });

  it('authorizes an owner Guardian request using the registered parent model', async () => {
    let allowed = true;
    const parentModel = 'gpt-5.5';
    setDiscoveredCodexModels([{ id: parentModel, name: parentModel, contextWindow: 272000, efforts: [], defaultEffort: null }]);
    bindHostedSessionProvider('owner-session', 'openai', (providerId, model) => allowed && providerId === 'openai' && model === parentModel);
    registerReviewerRouteContext('owner-session', 'owner-thread', parentModel);
    const transform = createModelRoutingTransform('oauth-bearer');
    const request = () => transform({ model: 'codex-auto-review' }, ctx('/responses', {
      'thread-id': 'owner-review', 'x-openai-subagent': 'guardian', 'x-codex-parent-thread-id': 'owner-thread',
    }));
    expect(await request()).toMatchObject({ upstreamOverride: 'https://chatgpt.com/backend-api/codex' });
    allowed = false;
    expect(await statusOf(await request())).toBe(403);
  });

  it('lets a guest request for a shared model continue to the session route', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    expect(await guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'guest-thread' }))).toBeUndefined();
  });

  // Unit, provider sharing §12. A registered split subscription and its native
  // OpenAI transport used different IDs; built-in-only tests missed the first-turn 403.
  it('dispatches only the exact leased share to ChatGPT and rejects a replaced lease', async () => {
    const sharedProviderId = 'openai-sub-test';
    const otherProviderId = 'openai-sub-other';
    const model = 'gpt-6.2-astra';
    const session = 'guest-session';
    const registered = { 'thread-id': 'guest-thread' };
    setGuestProviderModelCatalogReader(() => {
      const catalog = getActiveCatalogWithCodexModels([{ id: model, name: model, contextWindow: 100_000,
        efforts: [], defaultEffort: null }]);
      const openai = catalog.providers.find(provider => provider.id === 'openai')!;
      return { ...catalog, providers: [...catalog.providers, { ...openai, id: sharedProviderId }, { ...openai, id: otherProviderId }] };
    });
    let allowed = true;
    const grant = registerGuestProviderRoute(session, sharedProviderId, () => allowed);
    const lease = { id: 'lease', configDir: '/unused', assertCurrent: () => {},
      readState: async () => ({ authenticated: true }), sharedProviderId };
    const release = registerSessionSubscriptionAccount(session, lease);
    const otherSession = 'other-guest-session';
    const otherGrant = registerGuestProviderRoute(otherSession, otherProviderId);
    registerComposed(otherSession, 'other-guest-thread', 'prompt');
    const releaseOther = registerSessionSubscriptionAccount(otherSession, {
      ...lease, id: 'other-lease', sharedProviderId: otherProviderId,
    });
    let releaseReplacement: (() => void) | undefined;
    try {
      const guard = createCodexGuestRoutingGuard(sharedProviderId, 'oauth-bearer', session);
      const request = (headers: Record<string, string> = {}) => guard({ model }, ctx('/responses', headers));
      const first = await request(registered);
      for (const result of [first, await request()]) {
        expect(result?.upstreamOverride).toBe('https://chatgpt.com/backend-api/codex');
        expect(result?.headerOverride?.authorization).toBeUndefined();
        expect(result?.dispatchGenerationValid?.()).toBe(true);
      }
      const otherThread = { 'thread-id': 'other-guest-thread' };
      const otherGuard = createCodexGuestRoutingGuard(otherProviderId, 'oauth-bearer', otherSession);
      const otherResult = await otherGuard({ model }, ctx('/responses', otherThread));
      expect(otherResult?.upstreamOverride).toBe('https://chatgpt.com/backend-api/codex');
      expect(await statusOf(request(otherThread))).toBe(403);
      expect(await statusOf(otherGuard({ model }, ctx('/responses', registered)))).toBe(403);
      expect(await statusOf(guard({ model: 'absent-from-catalog' }, ctx('/responses', registered)))).toBe(403);
      allowed = false;
      expect(await statusOf(request(registered))).toBe(403);
      allowed = true;
      releaseReplacement = registerSessionSubscriptionAccount(session, { ...lease, sharedProviderId: otherProviderId });
      expect(first?.dispatchGenerationValid?.()).toBe(false);
      expect(await statusOf(request())).toBe(403);
      expect(await statusOf(request(registered))).toBe(403);
      expect(otherResult?.dispatchGenerationValid?.()).toBe(true);
      otherGrant.release();
      expect(otherResult?.dispatchGenerationValid?.()).toBe(false);
      expect(await statusOf(otherGuard({ model }, ctx('/responses', otherThread)))).toBe(403);
    } finally {
      otherGrant.release();
      grant.release();
      unregister(otherSession);
      releaseOther();
      releaseReplacement?.();
      release();
    }
  });

  // Unit regression: provider-group admission sees the account pool, but the
  // outbound proxy previously checked only default-account discovery. Existing
  // guard fixtures put every model in that default catalog and missed this 403.
  // Minimum: a valid guest/session grant and one model found only in the pool.
  // The existing proxy graph is imported once; this case adds no process, I/O,
  // or real wait. Standalone timings are recorded in the PR validation.
  it('uses live pooled membership for guest inference without bypassing model grants', async () => {
    const model = { id: 'pool-only-model', name: 'Pool only model', contextWindow: 100_000,
      efforts: [], defaultEffort: null };
    let pooledModels = [model];
    let allowed = true;
    setDiscoveredCodexModels([]);
    const authorize = vi.fn((candidate: string) => allowed && candidate === model.id);
    registerGuestProviderRoute('guest-session', 'openai', authorize, () => true);
    const guard = createCodexGuestRoutingGuard('openai', 'oauth-bearer', 'guest-session');
    const request = () => guard({ model: model.id }, ctx('/responses', { 'thread-id': 'guest-thread' }));

    // Reproduce the old reader: authorization succeeds, catalog membership fails.
    setGuestProviderModelCatalogReader(getActiveCatalog);
    expect(await statusOf(request())).toBe(403);
    expect(authorize).toHaveReturnedWith(true);

    setGuestProviderModelCatalogReader(() => getActiveCatalogWithCodexModels(pooledModels));
    expect(await request()).toBeUndefined();
    allowed = false;
    expect(await statusOf(request())).toBe(403);
    allowed = true;
    expect(await request()).toBeUndefined();
    pooledModels = [];
    const unavailable = await request();
    let status = 0;
    let body = '';
    await unavailable!.localHandler!({ res: {
      writeHead: (value: number) => { status = value; }, end: (value: string) => { body = value; },
    } } as never);
    expect(status).toBe(403);
    expect(decideProviderGroupFailure({ errorStatus: status, message: JSON.parse(body).error.message }, 'run'))
      .toEqual({ action: 'switch', cause: 'failed', connection: null, cool: false });
  });

  it('refuses a model the shared provider does not offer, even from the guest session', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    expect(await statusOf(guard({ model: 'other-model' }, ctx('/responses', { 'thread-id': 'guest-thread' })))).toBe(403);
    expect(await statusOf(guard({ model: 'codex/gpt-5.5' }, ctx('/responses', { 'thread-id': 'guest-thread' })))).toBe(403);
  });

  // A member allowlist must also guard the frozen custom path and take effect without restarting the task.
  it('rechecks model grants for custom routes and refuses requests without a task identity', async () => {
    let allowed = true;
    registerGuestProviderRoute('guest-session', 'shared-a', (model) => allowed && model === 'shared-model', () => true);
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    const path = `${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`;
    const request = () => guard({ model: 'shared-model' }, ctx(path, { 'thread-id': 'guest-thread' }));
    expect(await request()).toBeUndefined();
    expect(await statusOf(guard({ model: 'shared-model' }, ctx(path)))).toBe(403);
    allowed = false;
    expect(await statusOf(request())).toBe(403);
    expect(await statusOf(guard({ model: 'other-model' }, ctx(path, { 'thread-id': 'guest-thread' })))).toBe(403);
  });

  // Unit regression for review 4327641928 / provider-sharing §12. Guest-only tests
  // missed same-account hosted requests. Minimum: authorized parent A and child B
  // at the same provider; the production proxy must deny B and observe live grants.
  it.each(['ordinary', 'custom'].flatMap(pathKind => ['shared-a', 'other-b'].map(childProvider => ({ pathKind, childProvider }))))('checks same-account child grants on $pathKind routes to $childProvider', async ({ pathKind, childProvider }) => {
    setCustomProviders(['shared-a', 'other-b'].map(id => buildUserProvider({ id, name: id, runtimes: {
      codex: { baseUrl: `https://${id}.example/v1`, wireProtocol: 'openai-responses', supportsImageGeneration: true,
        models: ['shared-model', 'private-model'].map(id => ({ id, name: id })) },
    } })));
    setCustomProviderKeyReader(() => 'fixture-key');
    let allowedModel = 'shared-model';
    bindHostedSessionProvider('owner-session', 'shared-a', (id, model) => model === allowedModel && id === (model === 'shared-model' ? 'shared-a' : childProvider));
    registerComposed('owner-session', 'owner-thread', 'prompt', {
      subagentRoute: { providerId: childProvider, catalogModel: 'private-model', reasoningEffort: null },
    });
    const routes = deriveCodexCustomProviderRoutes(getActiveCatalog());
    const path = pathKind === 'custom' ? `${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/${routes[0].routeId}/responses` : '/responses';
    const transform = createModelRoutingTransform('env-key', routes);
    const request = (child: boolean) => transform({ model: 'shared-model' }, ctx(path, child ? {
      'thread-id': 'owner-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'owner-thread',
    } : { 'thread-id': 'owner-thread' }));
    expect(await request(false)).toMatchObject({ upstreamOverride: 'https://shared-a.example/v1' });
    expect(await statusOf(await request(true))).toBe(403);
    allowedModel = 'private-model';
    expect(await request(true)).toMatchObject({ upstreamOverride: `https://${childProvider}.example/v1` });
    allowedModel = '';
    expect(await statusOf(await request(true))).toBe(403);
    setSessionProvider('local-session', 'shared-a');
    registerComposed('local-session', 'local-thread', 'prompt');
    expect(await transform({ model: 'private-model' }, ctx(path, { 'thread-id': 'local-thread' })))
      .toMatchObject({ upstreamOverride: 'https://shared-a.example/v1' });
  });

  // Unit regression for review 4326610462: the public guard must authorize Guardian's
  // actual reviewer model, including live revocation. Existing tests only sent catalog ids;
  // the minimal failure is an allowlisted parent with the internal codex-auto-review marker.
  it.each([
    ['shared-a', '/responses'],
    ['shared-a', `${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`],
    ['openai', '/responses'],
  ])('authorizes Guardian by its parent model on %s %s', async (providerId, path) => {
    const model = providerId === 'openai' ? 'gpt-5.5' : 'shared-model';
    let allowed = true;
    registerGuestProviderRoute('guest-session', providerId, candidate => allowed && candidate === model, () => true);
    registerReviewerRouteContext('guest-session', 'guest-thread', model);
    const guard = createCodexGuestRoutingGuard(providerId, providerId === 'openai' ? 'oauth-bearer' : 'env-key', 'guest-session');
    const body = { model: 'codex-auto-review' };
    const request = () => guard(body, ctx(path, {
      'thread-id': 'guardian-child',
      'x-openai-subagent': 'guardian',
      'x-codex-parent-thread-id': 'guest-thread',
    }));
    expect(await request()).toBeUndefined();
    expect(await statusOf(guard(body, ctx(path, { 'thread-id': 'guest-thread' })))).toBe(403);
    allowed = false;
    expect(await statusOf(request())).toBe(403);
  });

  it('refuses requests that do not belong to the registered guest session', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    // 认不出会话：分享的是自定义供应商，没有可直达的默认路由。
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses')))).toBe(403);
    // 会话属于本机用户自己的任务。
    setSessionProvider('owner-session', 'shared-a');
    registerComposed('owner-session', 'owner-thread', 'prompt');
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'owner-thread' })))).toBe(403);
  });

  // A guest Codex fork binds its proxy to the fork host's own key, which is never registered:
  // thread/fork and rollback need no upstream, so every request must be refused, including
  // control-plane GETs and headers that name another guest's registered thread.
  it('refuses everything for a proxy bound to an unregistered guest session', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'local-fork:00000000-0000-4000-8000-000000000000');
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses')))).toBe(403);
    expect(await statusOf(guard(undefined, ctx('/models', {}, 'GET')))).toBe(403);
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'guest-thread' })))).toBe(403);
    expect(await statusOf(guard({ model: 'other-model' }, ctx(`${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`)))).toBe(403);
  });

  it('routes an unresolved request straight to the default upstream only when that is the shared provider', async () => {
    const gateway = createCodexGuestRoutingGuard('xd', 'env-key');
    // 模型核对按 xd 的目录：这里的 fixture 没有 xd 模型，所以推理请求被拒；非推理路径只看默认路由。
    expect(await gateway({ model: 'gpt-image-1' }, ctx('/images/generations'))).toBeNull();
    const mismatched = createCodexGuestRoutingGuard('xd', 'oauth-bearer');
    return statusOf(mismatched({ model: 'gpt-image-1' }, ctx('/images/generations')))
      .then((status) => expect(status).toBe(403));
  });

  it('leaves custom-provider paths and control-plane requests to the frozen routing', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    expect(await guard({ model: 'other-model' }, ctx(`${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`))).toBeUndefined();
    expect(await guard(undefined, ctx('/models', {}, 'GET'))).toBeUndefined();
  });
});

/**
 * 测试价值（OpenAI OAuth 受邀/托管会话 WebSocket 增量传输）
 * - 可观察结果：经真实 createCodexProxyHost + createAnthropicCompatProxy 回环 WS 代理，验证：
 *   1) 受邀与托管 OpenAI OAuth 会话可升级 WS 并透传增量 `response.create`（含 fast policy 限制与 guest usage 计量）；
 *   2) 每帧实时校验模型白名单、成员预算与缺失 model 拦截，被拒帧绝不到达上游且重连干净回退 426 → HTTP 403；
 *   3) `guestRoute.release()`、`ownerRoute.release()`、`setProvider`、`clearSessionProvider`、lease 替换/撤销立即断开活跃 WS；
 *   4) 非 OAuth、非 OpenAI 订阅、API-key pool、subagent/guardian、body recovery、跨会话伪造、未登记受邀会话、入站鉴权失败仍回退 426 / 403。
 * - 覆盖缺口：此前单测仅覆盖 HTTP routing guard 或全量拒绝 WS；无法防止 WS 绕过准入/预算/撤权或漏记用量。
 * - 最小失败输入：受邀/托管会话在活跃 WS 上发送被拒模型或释放授权后继续发帧。
 * - tier：unit（回环 `listen(0)`，无模块重置、无 ≥100ms 真实等待）。
 */
describe('Codex proxy gated WebSocket passthrough for guest and hosted OpenAI OAuth sessions', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    resetGuestProviderRoutesForTest();
    clearAllSessionProviders();
    setCustomProviders([]);
    setDiscoveredCodexModels([]);
  });

  async function startLoopbackWsUpstream(onMessage?: (ws: WebSocket, parsed: Record<string, unknown>, count: number) => void) {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    const received: Array<Record<string, unknown>> = [];
    const upstreamSockets = new Set<WebSocket>();
    wss.on('connection', (ws) => {
      upstreamSockets.add(ws);
      ws.on('close', () => upstreamSockets.delete(ws));
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        received.push(parsed);
        if (onMessage) {
          onMessage(ws, parsed, received.length);
        } else {
          ws.send(JSON.stringify({
            type: 'response.completed',
            response: {
              id: `resp_${received.length}`,
              model: parsed.model,
              usage: {
                input_tokens: 120,
                output_tokens: 30,
                input_tokens_details: { cached_tokens: 20 },
              },
            },
          }));
        }
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      for (const ws of upstreamSockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { url: `http://127.0.0.1:${port}`, received, upstreamSockets };
  }

  function createLiveCodexHost(opts: {
    upstreamUrl: string;
    fastAllowed?: () => boolean;
    authorizeInbound?: ProxyOptions['authorizeInbound'];
    extraOpenAiProviders?: ReadonlySet<string>;
    onFitRequest?: () => Promise<void>;
  }) {
    const host = createCodexProxyHost({
      bearerKeyFromHeaders: () => null,
      reportCindyGatewayKeyRejected: () => {},
      createAttachmentRecovery: () => () => null,
      createRequestSizeController: (_resolve: unknown, preprocessor: import('@cindy/anthropic-compat-proxy').InlineImagePreprocessor) => ({
        preprocessor,
        control: async () => {
          await opts.onFitRequest?.();
          return null;
        },
      }),
      restrictSubscriptionRequest: (body: unknown) => (opts.fastAllowed?.() === false ? standardSpeedRequest(body) : null),
      withSubscriptionFastRequestPolicy: (decision: RoutingDecision | null) => decision,
      peekGrokAccessToken: () => null,
      isClaudeSubscriptionProviderId: (id?: string | null) => id === 'anthropic',
      isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai',
      buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:2/v1',
      CODEX_OAUTH_UPSTREAM: opts.upstreamUrl,
      claudeUpstreamEndpoint: () => 'http://127.0.0.1:2',
      isOpenAiSubscriptionProviderId: (id?: string | null) =>
        id === 'openai' || (!!id && opts.extraOpenAiProviders?.has(id) === true),
      createXaiProxyAuthInvalidationObserver: () => () => null,
      resolveDesktopOutboundProxy: async () => null,
      outboundFetch: async () => new Response(null),
      readSilentEncryptedRetrySettings: () => ({ enabled: false }),
      recordXaiRateLimitSnapshot: () => {},
      CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-cindy-image-generation-actor',
      codexCustomProviderRoutesSignature: () => '',
      findCodexAppliedCustomProviderRoute: () => null,
      isCodexCustomProviderNamespacePath,
      parseCodexCustomProviderPath,
      relativeProviderRequestPath: (url: string) => url,
      setAppliedCustomProviderRoutes: () => {},
      ...(opts.authorizeInbound ? { authorizeInbound: opts.authorizeInbound } : {}),
    } as unknown as CodexProxyHostPorts);
    cleanups.push(() => host.disposeCodexProxy());
    return host;
  }

  function wsUrl(httpBase: string, path = '/v1/responses'): string {
    return `${httpBase.replace(/^http:/, 'ws:')}${path}`;
  }

  async function openClientWs(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
    const client = new WebSocket(url, { headers, perMessageDeflate: false });
    cleanups.push(() => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
        client.terminate();
      }
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', (error) => reject(error));
      client.once('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
    });
    return client;
  }

  async function expectUpgradeStatus(url: string, headers: Record<string, string>, expectedStatus: number): Promise<void> {
    const client = new WebSocket(url, { headers, perMessageDeflate: false });
    cleanups.push(() => client.terminate());
    const status = await new Promise<number>((resolve, reject) => {
      client.once('open', () => {
        client.terminate();
        reject(new Error('Expected upgrade rejection but WebSocket opened'));
      });
      client.once('unexpected-response', (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      client.once('error', (error) => reject(error));
    });
    expect(status).toBe(expectedStatus);
  }

  async function sendAndReceiveJson(client: WebSocket, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const nextMessage = once(client, 'message');
    client.send(JSON.stringify(payload));
    const [raw] = await nextMessage;
    return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  }

  it('forwards incremental guest OpenAI OAuth WS frames, enforces Fast policy, and meters usage', async () => {
    setDiscoveredCodexModels([{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null }]);
    const upstream = await startLoopbackWsUpstream();
    let fastAllowed = false;
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, fastAllowed: () => fastAllowed });
    const usageSamples: GuestRequestUsage[] = [];
    const guest = registerGuestProviderRoute(
      'guest-ws-session',
      'openai',
      async (model) => model === 'gpt-5.5',
      () => true,
      undefined,
      (sample) => usageSamples.push(sample),
    );
    cleanups.push(() => guest.release());
    host.registerComposed('guest-ws-session', 'guest-ws-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('guest-ws-scope', 'oauth-bearer', [], 'openai', 'guest-ws-session');
    const endpoint = host.getCodexCustomContextProxyEndpoint('guest-ws-scope');

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': 'guest-ws-thread' });
    const turn1 = await sendAndReceiveJson(client, {
      type: 'response.create',
      model: 'gpt-5.5',
      service_tier: 'priority',
      input: [{ type: 'message', role: 'user', content: 'first' }],
    });
    expect(turn1.type).toBe('response.completed');
    expect(upstream.received[0]?.service_tier).toBe('default');

    fastAllowed = true;
    const turn2 = await sendAndReceiveJson(client, {
      type: 'response.create',
      model: 'gpt-5.5',
      service_tier: 'priority',
      previous_response_id: 'resp_1',
      input: [{ type: 'function_call_output', call_id: 'c1', output: 'delta' }],
    });
    expect(turn2.type).toBe('response.completed');
    expect(upstream.received).toHaveLength(2);
    expect(upstream.received[1]).toMatchObject({
      model: 'gpt-5.5',
      service_tier: 'priority',
      previous_response_id: 'resp_1',
    });
    expect(usageSamples).toEqual([
      { model: 'gpt-5.5', inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, cacheCreateTokens: 0 },
      { model: 'gpt-5.5', inputTokens: 100, outputTokens: 30, cacheReadTokens: 20, cacheCreateTokens: 0 },
    ]);
  });

  it('blocks denied or budget-paused guest WS frames before upstream and falls back cleanly via 426 to HTTP 403', async () => {
    setDiscoveredCodexModels([
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null },
      { id: 'gpt-5.5-pro', name: 'GPT-5.5 Pro', contextWindow: 128_000, efforts: [], defaultEffort: null },
    ]);
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    let budgetPaused = false;
    const budgetCode = 'REMOTE_AGENT_MEMBER_BUDGET_PAUSED';
    const budgetMsg = `[${budgetCode}] Model paused by share limit.`;
    const guest = registerGuestProviderRoute(
      'guest-budget-session',
      'openai',
      async (model) => !budgetPaused && model === 'gpt-5.5',
      () => true,
      (model) => (budgetPaused && model === 'gpt-5.5' ? { code: budgetCode, message: budgetMsg } : null),
    );
    cleanups.push(() => guest.release());
    host.registerComposed('guest-budget-session', 'guest-budget-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('guest-budget-scope', 'oauth-bearer', [], 'openai', 'guest-budget-session');
    const endpoint = host.getCodexCustomContextProxyEndpoint('guest-budget-scope');

    // 1) Turn 1 succeeds over WS; then budget pauses mid-session.
    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': 'guest-budget-thread' });
    const first = await sendAndReceiveJson(client, { type: 'response.create', model: 'gpt-5.5', input: [] });
    expect(first.type).toBe('response.completed');

    budgetPaused = true;
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', previous_response_id: 'resp_1', input: [] }));
    await closed;
    expect(upstream.received).toHaveLength(1);

    // 2) Reconnect gets 426 -> Codex falls back to HTTP -> HTTP returns canonical 403 budget denial.
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': 'guest-budget-thread' }, 426);
    const httpRes = await fetch(`${endpoint}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'guest-budget-thread' },
      body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
    });
    expect(httpRes.status).toBe(403);
    const httpJson = await httpRes.json() as { error: { code: string; message: string } };
    expect(httpJson.error).toMatchObject({ code: budgetCode, message: budgetMsg });
  });

  it.each([
    { label: 'disallowed model', payload: { type: 'response.create', model: 'gpt-5.5-pro', input: [] } },
    { label: 'gateway-prefixed model', payload: { type: 'response.create', model: 'codex/gpt-5.5', input: [] } },
    { label: 'missing model on response.create', payload: { type: 'response.create', input: [] } },
  ])('blocks $label on guest WS before forwarding any bytes to upstream', async ({ payload }) => {
    setDiscoveredCodexModels([
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null },
      { id: 'gpt-5.5-pro', name: 'GPT-5.5 Pro', contextWindow: 128_000, efforts: [], defaultEffort: null },
    ]);
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    const guest = registerGuestProviderRoute('guest-reject', 'openai', async (model) => model === 'gpt-5.5', () => true);
    cleanups.push(() => guest.release());
    host.registerComposed('guest-reject', 'guest-reject-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('guest-reject-scope', 'oauth-bearer', [], 'openai', 'guest-reject');
    const endpoint = host.getCodexCustomContextProxyEndpoint('guest-reject-scope');

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': 'guest-reject-thread' });
    const closed = once(client, 'close');
    client.send(JSON.stringify(payload));
    await closed;
    expect(upstream.received).toHaveLength(0);
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': 'guest-reject-thread' }, 426);
  });

  it.each([
    'guestRoute.release',
    'clearSessionProvider',
    'clearAllSessionProviders',
    'subscription-lease-released',
    'ownerRoute.release',
    'ownerRoute.setProvider',
  ] as const)('immediately disconnects active idle WS and declines reconnect on %s', async (trigger) => {
    setDiscoveredCodexModels([{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null }]);
    const upstream = await startLoopbackWsUpstream();
    const isOwner = trigger.startsWith('ownerRoute.');
    const isLease = trigger === 'subscription-lease-released';
    const providerId = isLease ? 'openai-shared-pool' : 'openai';
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });

    let endpoint: string;
    let revoke: () => void;
    const threadId = `revoke-thread-${trigger}`;
    const sessionId = `revoke-session-${trigger}`;

    if (isOwner) {
      host.setCodexProxyAuthInjection('oauth-bearer');
      await host.ensureCodexProxyReady();
      endpoint = host.getCodexProxyEndpoint();
      const ownerRoute = bindHostedSessionProvider(sessionId, 'openai', (provider, model) => provider === 'openai' && model === 'gpt-5.5');
      cleanups.push(() => ownerRoute.release());
      host.registerComposed(sessionId, threadId, 'prompt');
      revoke = trigger === 'ownerRoute.release'
        ? () => ownerRoute.release()
        : () => ownerRoute.setProvider('xd');
    } else {
      let releaseLease: (() => void) | undefined;
      if (isLease) {
        releaseLease = registerSessionSubscriptionAccount(sessionId, {
          id: 'lease-1',
          sharedProviderId: providerId,
          configDir: '/tmp/lease-1',
          assertCurrent: () => {},
          readState: async () => ({ authenticated: true }),
        });
        cleanups.push(() => releaseLease?.());
      }
      const guestRoute = registerGuestProviderRoute(sessionId, providerId, async (model) => model === 'gpt-5.5', () => true);
      cleanups.push(() => guestRoute.release());
      host.registerComposed(sessionId, threadId, 'prompt');
      await host.ensureCodexCustomContextProxyReady(`scope-${trigger}`, 'oauth-bearer', [], providerId, sessionId);
      endpoint = host.getCodexCustomContextProxyEndpoint(`scope-${trigger}`);
      revoke = trigger === 'guestRoute.release'
        ? () => guestRoute.release()
        : trigger === 'clearSessionProvider'
          ? () => clearSessionProvider(sessionId)
          : trigger === 'clearAllSessionProviders'
            ? () => clearAllSessionProviders()
            : () => releaseLease?.();
    }

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': threadId });
    expect(upstream.upstreamSockets.size).toBe(1);
    const [upstreamWs] = [...upstream.upstreamSockets];
    const clientClosed = once(client, 'close');
    const upstreamClosed = once(upstreamWs!, 'close');

    // Revoke while the socket is completely idle — both client & upstream must sever immediately.
    revoke();
    await Promise.all([clientClosed, upstreamClosed]);

    // Subsequent reconnect must get 426 (never reopen WS or fall back to local WS).
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': threadId }, 426);
  });

  it('enforces live per-frame model access on hosted owner WS and aborts prewarmed sockets that later bind to hosted sessions', async () => {
    setDiscoveredCodexModels([
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null },
      { id: 'gpt-5.5-pro', name: 'GPT-5.5 Pro', contextWindow: 128_000, efforts: [], defaultEffort: null },
    ]);
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    host.setCodexProxyAuthInjection('oauth-bearer');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();

    let allowed = true;
    const ownerRoute = bindHostedSessionProvider(
      'hosted-owner-ws',
      'openai',
      (provider, model) => allowed && provider === 'openai' && model === 'gpt-5.5',
    );
    cleanups.push(() => ownerRoute.release());
    host.registerComposed('hosted-owner-ws', 'hosted-owner-thread', 'prompt');

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': 'hosted-owner-thread' });
    const ok = await sendAndReceiveJson(client, { type: 'response.create', model: 'gpt-5.5', input: [] });
    expect(ok.type).toBe('response.completed');

    allowed = false;
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', previous_response_id: 'resp_1', input: [] }));
    await closed;
    expect(upstream.received).toHaveLength(1);
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': 'hosted-owner-thread' }, 426);

    // Prewarmed WS opened before registerComposed cannot bypass a hosted binding added later.
    const prewarmed = await openClientWs(wsUrl(endpoint), { 'thread-id': 'prewarm-hosted-thread' });
    const lateOwner = bindHostedSessionProvider('late-hosted', 'openai', () => true);
    cleanups.push(() => lateOwner.release());
    host.registerComposed('late-hosted', 'prewarm-hosted-thread', 'prompt');
    const prewarmClosed = once(prewarmed, 'close');
    prewarmed.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));
    await prewarmClosed;
    expect(upstream.received).toHaveLength(1);
  });

  it('declines non-OAuth, non-OpenAI, pooled API-key, subagent, recovery, spoofed, and unauthorized WS upgrades', async () => {
    setDiscoveredCodexModels([{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null }]);
    setCustomProviders([buildUserProvider({
      id: 'shared-a',
      name: 'Shared A',
      runtimes: { codex: { baseUrl: 'https://shared-a.example/v1', wireProtocol: 'openai-responses', models: [{ id: 'shared-model', name: 'Shared' }] } },
    })]);
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({
      upstreamUrl: upstream.url,
      authorizeInbound: ({ headers }) => (headers['x-cindy-proxy-token'] === 'valid-token'
        ? null
        : { status: 403, code: 'inbound_credentials_required', message: 'denied' }),
    });
    const authHeaders = { 'x-cindy-proxy-token': 'valid-token' };

    // 1) Guest on non-OAuth authInjection -> 426
    const envGuest = registerGuestProviderRoute('guest-env', 'openai', async () => true);
    cleanups.push(() => envGuest.release());
    await host.ensureCodexCustomContextProxyReady('scope-env', 'env-key', [], 'openai', 'guest-env');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-env')), authHeaders, 426);

    // 2) Guest on non-OpenAI provider (xd / custom) even with oauth-bearer -> 426
    const customGuest = registerGuestProviderRoute('guest-custom', 'shared-a', async () => true);
    cleanups.push(() => customGuest.release());
    await host.ensureCodexCustomContextProxyReady('scope-custom', 'oauth-bearer', [], 'shared-a', 'guest-custom');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-custom')), authHeaders, 426);

    // 3) Guest on OpenAI OAuth: verify inbound auth 403, subagents, cross-session spoof, pool route, custom namespace, recovery -> 426
    const openaiGuest = registerGuestProviderRoute('guest-oa', 'openai', async () => true);
    cleanups.push(() => openaiGuest.release());
    host.registerComposed('guest-oa', 'guest-oa-thread', 'prompt');
    host.registerComposed('other-session', 'other-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('scope-oa', 'oauth-bearer', [], 'openai', 'guest-oa');
    const guestEndpoint = host.getCodexCustomContextProxyEndpoint('scope-oa');

    // Missing inbound token -> 403
    await expectUpgradeStatus(wsUrl(guestEndpoint), { 'thread-id': 'guest-oa-thread' }, 403);
    // Cross-session thread header spoofing -> 426
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'other-thread' }, 426);
    // Collab subagent & Guardian subagent -> 426
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'child-t', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'guest-oa-thread' }, 426);
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guard-t', 'x-openai-subagent': 'guardian', 'x-codex-parent-thread-id': 'guest-oa-thread' }, 426);
    // Custom provider namespace URL -> 426
    await expectUpgradeStatus(wsUrl(guestEndpoint, `${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);
    // API-key pool execution route -> 426
    const releasePool = bindPoolExecutionRoute('guest-oa', {
      providerId: 'openai',
      connectionId: 'official-key',
      captureTurnRejection: () => undefined,
      assertCurrent: () => {},
    });
    cleanups.push(() => releasePool());
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);
    releasePool();

    // Armed HTTP body recovery -> 426 (open once so armCodexHttpRecovery finds a live socket)
    const activeForRecovery = await openClientWs(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' });
    const recoveryClosed = once(activeForRecovery, 'close');
    expect(host.armCodexHttpRecovery({
      sessionId: 'guest-oa',
      threadId: 'guest-oa-thread',
      message: 'This request does not support user-supplied input item IDs.',
    })).toBe('responses_input_item_ids_unsupported');
    await recoveryClosed;
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);

    // 4) Unregistered guest session (e.g. fork proxy) -> 426
    await host.ensureCodexCustomContextProxyReady('scope-unreg', 'oauth-bearer', [], 'openai', 'unregistered-guest');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-unreg')), authHeaders, 426);
  });

  // Review regression (Greptile P1 / PR #14835): model grants and member budgets
  // can tighten while fitWebSocketRequest awaits image compression or attachment
  // recovery with the session binding unchanged. Both guest and hosted-owner WS
  // paths must re-verify live model/budget access after fitting before forwarding.
  it.each(['guest', 'hosted-owner'] as const)('blocks %s WS frame when model access or budget is revoked during async fitWebSocketRequest', async (mode) => {
    setDiscoveredCodexModels([{ id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null }]);
    const upstream = await startLoopbackWsUpstream();
    let resolveFitStarted!: () => void;
    let releaseFit!: () => void;
    const fitStarted = new Promise<void>((resolve) => { resolveFitStarted = resolve; });
    const fitGate = new Promise<void>((resolve) => { releaseFit = resolve; });
    const host = createLiveCodexHost({
      upstreamUrl: upstream.url,
      onFitRequest: async () => {
        resolveFitStarted();
        await fitGate;
      },
    });
    let modelAllowed = true;
    const sessionId = `midfit-session-${mode}`;
    const threadId = `midfit-thread-${mode}`;
    let endpoint: string;
    if (mode === 'guest') {
      const guest = registerGuestProviderRoute(sessionId, 'openai', async (model) => modelAllowed && model === 'gpt-5.5', () => true);
      cleanups.push(() => guest.release());
      host.registerComposed(sessionId, threadId, 'prompt');
      await host.ensureCodexCustomContextProxyReady(`scope-${mode}`, 'oauth-bearer', [], 'openai', sessionId);
      endpoint = host.getCodexCustomContextProxyEndpoint(`scope-${mode}`);
    } else {
      host.setCodexProxyAuthInjection('oauth-bearer');
      await host.ensureCodexProxyReady();
      endpoint = host.getCodexProxyEndpoint();
      const owner = bindHostedSessionProvider(sessionId, 'openai', (provider, model) => modelAllowed && provider === 'openai' && model === 'gpt-5.5');
      cleanups.push(() => owner.release());
      host.registerComposed(sessionId, threadId, 'prompt');
    }

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': threadId });
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));

    // Pre-fit check passed; now revoke model/budget while fitWebSocketRequest is suspended.
    await fitStarted;
    modelAllowed = false;
    releaseFit();
    await closed;

    expect(upstream.received).toHaveLength(0);
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': threadId }, 426);
  });

  // Self-audit regressions: (1) a hosted owner binding released before its first
  // WS upgrade must stay declined rather than slipping into local WS; (2) changing
  // shared-proxy authInjection off oauth-bearer aborts an established hosted WS on
  // the next chunk; (3) response.id correlation keeps guest usage metering aligned
  // when a failed response emits both response.failed and a trailing error frame.
  it('blocks pre-WS revoked hosted sessions, enforces live authInjection changes, and correlates guest WS usage by response.id', async () => {
    setDiscoveredCodexModels([
      { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 128_000, efforts: [], defaultEffort: null },
      { id: 'gpt-5.5-mini', name: 'GPT-5.5 Mini', contextWindow: 128_000, efforts: [], defaultEffort: null },
    ]);
    const upstream = await startLoopbackWsUpstream((ws, parsed, count) => {
      if (count === 1) {
        ws.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_fail' } }));
        ws.send(JSON.stringify({ type: 'response.failed', response: { id: 'resp_fail', error: { code: 'server_error' } } }));
        ws.send(JSON.stringify({ type: 'error', error: { code: 'server_error', message: 'trailing error' } }));
      } else {
        ws.send(JSON.stringify({ type: 'response.created', response: { id: 'resp_ok' } }));
        ws.send(JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_ok',
            model: parsed.model,
            usage: { input_tokens: 90, output_tokens: 15, input_tokens_details: { cached_tokens: 10 } },
          },
        }));
      }
    });
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    host.setCodexProxyAuthInjection('oauth-bearer');
    await host.ensureCodexProxyReady();
    const sharedEndpoint = host.getCodexProxyEndpoint();

    // 1) Hosted owner revoked before its very first WS upgrade -> still 426, never local WS.
    const preRevoked = bindHostedSessionProvider('pre-revoked-owner', 'openai', () => true);
    host.registerComposed('pre-revoked-owner', 'pre-revoked-thread', 'prompt');
    preRevoked.release();
    await expectUpgradeStatus(wsUrl(sharedEndpoint), { 'thread-id': 'pre-revoked-thread' }, 426);

    // 2) Active hosted WS aborts immediately if shared authInjection leaves oauth-bearer.
    const liveOwner = bindHostedSessionProvider('auth-switch-owner', 'openai', () => true);
    cleanups.push(() => liveOwner.release());
    host.registerComposed('auth-switch-owner', 'auth-switch-thread', 'prompt');
    const ownerWs = await openClientWs(wsUrl(sharedEndpoint), { 'thread-id': 'auth-switch-thread' });
    host.setCodexProxyAuthInjection('env-key');
    const ownerClosed = once(ownerWs, 'close');
    ownerWs.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));
    await ownerClosed;
    expect(upstream.received).toHaveLength(0);

    // 3) Guest WS usage metering stays correlated by response.id across response.failed + trailing error.
    const usageSamples: GuestRequestUsage[] = [];
    const guest = registerGuestProviderRoute(
      'guest-corr-session',
      'openai',
      async (model) => model === 'gpt-5.5' || model === 'gpt-5.5-mini',
      () => true,
      undefined,
      (sample) => usageSamples.push(sample),
    );
    cleanups.push(() => guest.release());
    host.registerComposed('guest-corr-session', 'guest-corr-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('scope-corr', 'oauth-bearer', [], 'openai', 'guest-corr-session');
    const guestWs = await openClientWs(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-corr')), { 'thread-id': 'guest-corr-thread' });

    const waitMessages = (expected: number) => new Promise<Array<Record<string, unknown>>>((resolve) => {
      const collected: Array<Record<string, unknown>> = [];
      const onMsg = (raw: WebSocket.RawData) => {
        collected.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
        if (collected.length === expected) {
          guestWs.off('message', onMsg);
          resolve(collected);
        }
      };
      guestWs.on('message', onMsg);
    });

    const firstTurn = waitMessages(3);
    guestWs.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));
    await firstTurn;
    expect(usageSamples).toHaveLength(0);

    const secondTurn = waitMessages(2);
    guestWs.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5-mini', input: [] }));
    await secondTurn;
    expect(usageSamples).toEqual([
      { model: 'gpt-5.5-mini', inputTokens: 80, outputTokens: 15, cacheReadTokens: 10, cacheCreateTokens: 0 },
    ]);
  });
});
