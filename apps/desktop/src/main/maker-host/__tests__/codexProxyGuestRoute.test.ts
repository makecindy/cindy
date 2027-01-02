import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { withRuntimePluginDefaults } from '../../../shared/pluginRuntime.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

const PRODUCT_MESSAGE = { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'prompt' }] };
const withProduct = (input: unknown[]) => [PRODUCT_MESSAGE, ...input];

vi.mock('../../mcp-integrations/codexEnvironment.desktop.js', () => ({
  hasAttestedCodexDescendantMcpContext: () => false,
  canCodexDescendantCallGhost: async () => false,
  getAttestedCodexDescendantWorkingDir: () => undefined,
}));
vi.mock('../../mcp-integrations/ghost.desktop.js', () => ({ isAgentPluginToolAvailableByInstance: () => false }));
vi.mock('../../maker-ipc/botAuthorizationHost.js', () => ({ isBotAuthorizationSession: async () => false }));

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
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../logger-adapter', () => ({
  createMakerLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(),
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
import { clearUsagePricing, createUsagePricingObserver, registerUsagePricing } from '../model-usage-pricing';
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

  it('keeps a rejected request outside the shared provider out of group failover', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'guest-session');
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

  it.each([
    ['a failed check', (): Promise<boolean> => Promise.reject(new Error('timeout')), 503, 'shared_provider_check_failed'],
    ['an explicit refusal', (): boolean => false, 403, 'shared_provider_only'],
  ] as const)('answers %s with its own status and lets a later allowed request through', async (_label, first, status, code) => {
    let calls = 0;
    registerGuestProviderRoute('flaky-guest', 'shared-a', (): boolean | Promise<boolean> => (calls++ === 0 ? first() : true));
    registerComposed('flaky-guest', 'flaky-thread', 'prompt');
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'flaky-guest');
    warn.mockClear();
    registerReviewerRouteContext('flaky-guest', 'flaky-thread', 'shared-model');
    const request = () => guard({ model: 'codex-auto-review', input: 'private-input' }, ctx('/responses?token=private-query', {
      'thread-id': 'flaky-thread', 'x-openai-subagent': 'guardian', 'x-codex-parent-thread-id': 'flaky-thread',
      authorization: 'Bearer private-header',
    }));
    let seen = 0;
    let body = '';
    await (await request())!.localHandler!({ res: {
      writeHead: (value: number) => { seen = value; },
      end: (value: string) => { body = value; },
    } } as never);
    expect(seen).toBe(status);
    expect(JSON.parse(body).error.code).toBe(code);
    expect(warn).toHaveBeenCalledWith('shared provider request refused', {
      reqId: 1, path: '/responses', requestModel: 'codex-auto-review', checkedModel: 'shared-model',
      stage: status === 503 ? 'check-failed' : 'denied',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
    expect(await request()).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    unregister('flaky-guest');
  });

  it('keeps refusing when the grant is released while its check fails', async () => {
    const guest = registerGuestProviderRoute('released-guest', 'shared-a', async () => {
      guest.release();
      throw new Error('timeout');
    });
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'released-guest');
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses')))).toBe(403);
  });

  it('lets a guest request for a shared model continue to the session route', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key');
    expect(await guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'guest-thread' }))).toBeUndefined();
  });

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
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses')))).toBe(403);
    setSessionProvider('owner-session', 'shared-a');
    registerComposed('owner-session', 'owner-thread', 'prompt');
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'owner-thread' })))).toBe(403);
  });

  it('refuses everything for a proxy bound to an unregistered guest session', async () => {
    const guard = createCodexGuestRoutingGuard('shared-a', 'env-key', 'local-fork:00000000-0000-4000-8000-000000000000');
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses')))).toBe(403);
    expect(await statusOf(guard(undefined, ctx('/models', {}, 'GET')))).toBe(403);
    expect(await statusOf(guard({ model: 'shared-model' }, ctx('/responses', { 'thread-id': 'guest-thread' })))).toBe(403);
    expect(await statusOf(guard({ model: 'other-model' }, ctx(`${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`)))).toBe(403);
  });

  it('routes an unresolved request straight to the default upstream only when that is the shared provider', async () => {
    const gateway = createCodexGuestRoutingGuard('xd', 'env-key');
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

describe('Codex proxy gated WebSocket passthrough for OpenAI OAuth sessions', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    resetGuestProviderRoutesForTest();
    clearAllSessionProviders();
    setCustomProviders([]);
    setDiscoveredCodexModels([]);
  });

  async function startLoopbackWsUpstream(
    onMessage?: (ws: WebSocket, parsed: Record<string, unknown>, count: number) => void,
    allowUpgrade: () => boolean = () => true,
  ) {
    const server = createServer();
    const wss = new WebSocketServer({
      server,
      verifyClient: (_info, done) => done(allowUpgrade(), 426),
    });
    const received: Array<Record<string, unknown>> = [];
    const httpReceived: Array<Record<string, unknown>> = [];
    server.on('request', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      httpReceived.push(body);
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of [
          { type: 'response.created', response: { id: 'resp_http', status: 'in_progress', output: [] } },
          { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: 'msg_http', content: [{ type: 'output_text', text: 'fallback-ok' }] } },
          { type: 'response.completed', response: { id: 'resp_http', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
        ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_http', output: [] }));
    });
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
    return { server, url: `http://127.0.0.1:${port}`, received, httpReceived, upstreamSockets };
  }

  function createLiveCodexHost(opts: {
    upstreamUrl: string;
    policyPorts?: Partial<CodexProxyHostPorts>;
    fastAllowed?: () => boolean;
    authorizeInbound?: ProxyOptions['authorizeInbound'];
    extraOpenAiProviders?: ReadonlySet<string>;
    onFitRequest?: () => Promise<void>;
    encryptedRetry?: boolean;
    outboundFetch?: typeof fetch;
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
      outboundFetch: opts.outboundFetch ?? (async () => new Response(null)),
      readSilentEncryptedRetrySettings: () => ({ enabled: opts.encryptedRetry ?? false }),
      recordXaiRateLimitSnapshot: () => {},
      CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-cindy-image-generation-actor',
      codexCustomProviderRoutesSignature: () => '',
      findCodexAppliedCustomProviderRoute: () => null,
      isCodexCustomProviderNamespacePath,
      parseCodexCustomProviderPath,
      relativeProviderRequestPath: (url: string) => url,
      setAppliedCustomProviderRoutes: () => {},
      ...opts.policyPorts,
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

  it('checks legacy and current transforms on a live registered child WebSocket and rechecks revocation', async () => {
    const upstream = await startLoopbackWsUpstream();
    const readSettings = () => withRuntimePluginDefaults(undefined, [{ pluginId: 'folder', points: ['will-model-request'] }]);
    let declared = false;
    let active = true;
    const screen = vi.fn(async () => ({
      action: 'transform' as const, ghostId: 'folder', ghostName: 'Folder',
      request: { type: 'response.create', model: 'gpt-5.5', input: 'folded' },
      ...(declared ? { readbackTool: 'read_original' } : {}),
    }));
    const control = createRuntimePluginControl({ readSettings, readTaskSettings: () => undefined, captureOwner: () => () => true, screen });
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => control, readSettings });
    const probe = vi.fn(async () => true);
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, policyPorts: {
      transformWebSocketModelRequest: policy.transformWebSocketModelRequest,
      hasAttestedCodexDescendantMcpContext: (thread, root, task) =>
        thread === 'future-child' && root === 'future-root' && task === 'future-task',
      canCodexDescendantCallGhost: async () => true,
      canCodexDescendantReadback: probe,
      isCodexDescendantReadbackCurrent: () => active,
    } });
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed('future-task', 'future-root', '');
    expect(host.registerChildThread('future-root', 'future-child')).toBe(true);
    await host.ensureCodexProxyReady();
    const client = await openClientWs(wsUrl(host.getCodexProxyEndpoint()), {
      'thread-id': 'future-child', 'x-openai-subagent': 'future-kind', 'x-codex-parent-thread-id': 'future-root',
    });
    const send = () => sendAndReceiveJson(client, { type: 'response.create', model: 'gpt-5.5', input: 'original' });
    await send();
    expect(screen).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
    declared = true;
    await send();
    expect(probe).toHaveBeenCalledWith('future-child', 'future-root', 'future-task', 'folder', 'read_original');
    active = false;
    await send();
    expect(upstream.received.map(body => body.input)).toEqual(['original', 'folded', 'original']);
    expect(upstream.httpReceived).toEqual([]);
  });

  it('checks collaboration readback for full and incremental requests on the available transport', async () => {
    const upstream = await startLoopbackWsUpstream();
    const readSettings = () => withRuntimePluginDefaults(undefined, [{ pluginId: 'folder', points: ['will-model-request'] }]);
    let declared = false;
    let attested = true;
    let readable = true;
    let gateway = true;
    const screen = vi.fn(async (_point: unknown, data: unknown) => {
      const request = (data as { request: Record<string, unknown> }).request;
      const input = request.input as Array<Record<string, unknown>>;
      return {
        action: 'transform' as const, ghostId: 'folder', ghostName: 'Folder',
        request: { ...request, input: [{ ...input[0], output: 'folded-pointer' }] },
        ...(declared ? { readbackTool: 'read_original' } : {}),
      };
    });
    const control = createRuntimePluginControl({ readSettings, readTaskSettings: () => undefined, captureOwner: () => () => true, screen });
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => control, readSettings });
    const probe = vi.fn(async () => readable);
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, policyPorts: {
      withRuntimeModelRequestPolicy: policy.withScopedRuntimeModelRequestPolicy,
      transformWebSocketModelRequest: policy.transformWebSocketModelRequest,
      hasAttestedCodexDescendantMcpContext: (thread, root, task) =>
        attested && thread === 'collab-frames-child' && root === 'collab-frames-root' && task === 'collab-frames-session',
      canCodexDescendantCallGhost: async () => gateway,
      canCodexDescendantReadback: probe,
      isCodexDescendantReadbackCurrent: () => readable,
    } });
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed('collab-frames-session', 'collab-frames-root', '');
    expect(host.registerChildThread('collab-frames-root', 'collab-frames-child')).toBe(true);
    setSessionProvider('collab-frames-session', 'openai');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const headers = {
      'thread-id': 'collab-frames-child', 'x-openai-subagent': 'collab_spawn',
      'x-codex-parent-thread-id': 'collab-frames-root',
    };
    let client: WebSocket | undefined;
    try {
      client = await openClientWs(wsUrl(endpoint), headers);
    } catch (error) {
      expect((error as Error).message).toBe('HTTP_426');
    }
    if (process.env.CINDY_EXPECT_COLLAB_WEBSOCKET === '1') expect(client).toBeDefined();
    if (!client) clearSessionProvider('collab-frames-session');
    const send = async (incremental: boolean, expected: string) => {
      const request = {
        model: 'gpt-5.5', ...(incremental ? { previous_response_id: 'previous-response' } : {}),
        input: [{ type: 'function_call_output', call_id: 'call-1', output: 'original-payload' }],
      };
      if (client) {
        await sendAndReceiveJson(client, { type: 'response.create', ...request });
      } else {
        const response = await fetch(`${endpoint}/v1/responses`, {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(request),
        });
        const responseBody = await response.text();
        expect(response.status, responseBody).toBe(200);
      }
      const received = client ? upstream.received : upstream.httpReceived;
      expect(received.at(-1)).toMatchObject({ input: [{ output: expected }] });
      expect(received.at(-1)?.previous_response_id).toBe(incremental ? 'previous-response' : undefined);
    };
    try {
      await send(false, 'original-payload');
      expect(probe).not.toHaveBeenCalled();
      declared = true;
      await send(false, 'folded-pointer');
      await send(true, 'folded-pointer');
      expect(probe).toHaveBeenCalledWith('collab-frames-child', 'collab-frames-root', 'collab-frames-session', 'folder', 'read_original');
      let releaseProbe!: (value: boolean) => void;
      let markProbeStarted!: () => void;
      const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve; });
      probe.mockImplementationOnce(() => {
        markProbeStarted();
        return new Promise<boolean>(resolve => { releaseProbe = resolve; });
      });
      const pending = send(true, 'original-payload');
      await probeStarted;
      readable = false;
      releaseProbe(true);
      await pending;
      await send(true, 'original-payload');
      attested = false;
      await send(false, 'original-payload');
      attested = true;
      readable = true;
      probe.mockRejectedValueOnce(new Error('readback probe failed'));
      await send(true, 'original-payload');
      gateway = false;
      await send(false, 'original-payload');
      expect(screen).toHaveBeenCalledTimes(6);
      for (const [, data] of screen.mock.calls) expect((data as { sessionId: string }).sessionId).toBe('collab-frames-session');
      expect(client ? upstream.httpReceived : upstream.received).toEqual([]);
    } finally {
      clearSessionProvider('collab-frames-session');
    }
  });

  const binary = process.env.CINDY_TEST_CODEX_BINARY;
  it.skipIf(!binary)('native Codex retries the collab upgrade over HTTP through the registered task policy', async () => {
    const upstream = await startLoopbackWsUpstream();
    const policy = vi.fn<NonNullable<CodexProxyHostPorts['withRuntimeModelRequestPolicy']>>(decision => decision);
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, policyPorts: {
      withRuntimeModelRequestPolicy: policy,
      hasAttestedCodexDescendantMcpContext: (thread, root, session) =>
        !!thread && thread !== root && root === 'native-root' && session === 'native-session',
      canCodexDescendantCallGhost: async () => true,
    } });
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const home = await mkdtemp(join(tmpdir(), 'cindy-collab-'));
    try {
      await writeFile(join(home, 'config.toml'), [
        'model="gpt-5.5"', 'model_provider="fixture"', 'cli_auth_credentials_store="file"',
        'check_for_update_on_startup=false', 'web_search="disabled"', `chatgpt_base_url="${endpoint}"`,
        '[analytics]', 'enabled=false', '[model_providers.fixture]', 'name="Fixture"',
        `base_url="${endpoint}/v1"`, 'wire_api="responses"', 'env_key="FIXTURE_API_KEY"',
        'requires_openai_auth=false', 'supports_websockets=true', 'request_max_retries=0',
        'http_headers={"x-openai-subagent"="collab_spawn","x-codex-parent-thread-id"="native-root"}',
      ].join('\n'));
      const { SystemRoot, PATH, TEMP, TMP } = process.env;
      const run = promisify(execFile)(binary!, [
        'exec', '--json', '--disable', 'shell_snapshot', '--disable', 'apps', '--disable', 'plugins',
        '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', 'Print fallback-ok',
      ], { cwd: home, timeout: 30_000, windowsHide: true, env: {
        SystemRoot, PATH, TEMP, TMP, CODEX_HOME: home, HOME: home, USERPROFILE: home, FIXTURE_API_KEY: 'fixture',
        HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint, NO_PROXY: '127.0.0.1,localhost', RUST_LOG: 'codex_core=warn',
      } });
      run.child.stdin?.end();
      const { stdout, stderr } = await run;
      expect(stderr).toMatch(/falling back to HTTP.*426/);
      expect(stdout).toContain('fallback-ok');
      expect(policy).toHaveBeenCalledTimes(1);
      expect(policy.mock.calls[0]?.[1]).toMatchObject({
        sessionId: 'native-session', independentTurnBudget: true, isReadbackAvailable: expect.any(Function),
      });
      expect(upstream.httpReceived).toHaveLength(1);
      expect(upstream.received).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 45_000);

  it('only forwards retrievable collab folds after WebSocket falls back to HTTP', async () => {
    const upstream = await startLoopbackWsUpstream();
    const readSettings = () => withRuntimePluginDefaults(undefined, [{ pluginId: 'folder', points: ['will-model-request'] }]);
    const payload = (output: string) => ({
      model: 'gpt-5.5', input: [{ type: 'function_call_output', call_id: 'call_1', output }],
    });
    let declared = false;
    let gateway = false;
    let current = true;
    const screen = vi.fn(async () => ({
      action: 'transform' as const, ghostId: 'folder', ghostName: 'Folder',
      request: payload('folded-pointer'),
      ...(declared ? { readbackTool: 'read_original' } : {}),
    }));
    const control = createRuntimePluginControl({ readSettings, readTaskSettings: () => undefined, captureOwner: () => () => true, screen });
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), control: () => control, readSettings });
    const probe = vi.fn(async () => false);
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, policyPorts: {
      withRuntimeModelRequestPolicy: policy.withScopedRuntimeModelRequestPolicy,
      hasAttestedCodexDescendantMcpContext: (thread, root, task) =>
        thread === 'collab-live-child' && root === 'collab-live-root' && task === 'collab-live-session',
      canCodexDescendantCallGhost: async () => gateway,
      canCodexDescendantReadback: probe,
      isCodexDescendantReadbackCurrent: () => current,
    } });
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed('collab-live-session', 'collab-live-root', 'prompt');
    expect(host.registerChildThread('collab-live-root', 'collab-live-child')).toBe(true);
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const headers = {
      'thread-id': 'collab-live-child',
      'x-openai-subagent': 'collab_spawn',
      'x-codex-parent-thread-id': 'collab-live-root',
    };
    await expectUpgradeStatus(wsUrl(endpoint), headers, 426);
    const send = async (expected: string, injected = true) => {
      const response = await fetch(`${endpoint}/v1/responses`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(payload('original-payload')),
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(upstream.httpReceived.at(-1)).toMatchObject({
        input: injected
          ? [
            { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'prompt' }] },
            { type: 'function_call_output', call_id: 'call_1', output: expected },
          ]
          : [{ type: 'function_call_output', call_id: 'call_1', output: expected }],
      });
    };
    await send('original-payload');
    expect(screen).not.toHaveBeenCalled();
    gateway = true;
    await send('original-payload');
    expect(screen).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
    declared = true;
    await send('original-payload');
    expect(probe).toHaveBeenCalledWith('collab-live-child', 'collab-live-root', 'collab-live-session', 'folder', 'read_original');
    probe.mockRejectedValueOnce(new Error('tool probe failed'));
    await send('original-payload');
    probe.mockResolvedValue(true);
    await send('folded-pointer', false);
    current = false;
    await send('original-payload');
    expect(upstream.httpReceived).toHaveLength(6);
    expect(upstream.received).toEqual([]);
  });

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

    const client = await openClientWs(wsUrl(endpoint), { 'thread-id': 'guest-budget-thread' });
    const first = await sendAndReceiveJson(client, { type: 'response.create', model: 'gpt-5.5', input: [] });
    expect(first.type).toBe('response.completed');

    budgetPaused = true;
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', previous_response_id: 'resp_1', input: [] }));
    await closed;
    expect(upstream.received).toHaveLength(1);

    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': 'guest-budget-thread' }, 426);
    const httpRes = await fetch(`${endpoint}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'guest-budget-thread' },
      body: JSON.stringify({ model: 'gpt-5.5', input: [] }),
    });
    expect(httpRes.status).toBe(403);
    const httpJson = await httpRes.json() as { error: { code: string; message: string } };
    expect(httpJson.error.code).toBe(budgetCode);
    expect(httpJson.error.message).toContain(budgetMsg);
    expect(httpJson.error.message).toContain('gpt-5.5');
    expect(httpJson.error.message).toContain(getActiveCatalog().providers.find(provider => provider.id === 'openai')!.name);
  });

  it.each([
    ['denied', false, 'restricted-model'],
    ['not offered', true, 'unlisted-model'],
  ] as const)('identifies the shared source and model when access is %s', async (_stage, allowed, model) => {
    setCustomProviders([buildUserProvider({
      id: 'shared-a', name: 'Team Provider',
      runtimes: { codex: { baseUrl: 'https://shared.example/v1', wireProtocol: 'openai-responses',
        models: [{ id: 'restricted-model', name: 'Restricted Model' }] } },
    })]);
    cleanups.push(() => setCustomProviders([]));
    const guest = registerGuestProviderRoute('guest-model-session', 'shared-a', () => allowed);
    cleanups.push(() => guest.release());
    const host = createLiveCodexHost({ upstreamUrl: 'http://127.0.0.1:2' });
    await host.ensureCodexCustomContextProxyReady('guest-model-scope', 'env-key', [], 'shared-a', 'guest-model-session');
    const endpoint = host.getCodexCustomContextProxyEndpoint('guest-model-scope');
    const response = await fetch(`${endpoint}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model }),
    });
    expect(response.status).toBe(403);
    const { error } = await response.json() as { error: { message: string } };
    expect(error.message).toContain(model);
    expect(error.message).toContain('Team Provider');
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

    revoke();
    await Promise.all([clientClosed, upstreamClosed]);

    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': threadId }, 426);
  });

  const collabHeaders = {
    'thread-id': 'native-child',
    'x-openai-subagent': 'collab_spawn',
    'x-codex-parent-thread-id': 'native-root',
  };

  it.each(['account', 'provider'])('evicts a proven child handshake when the %s is replaced', async binding => {
    let allow = true;
    const upstream = await startLoopbackWsUpstream(undefined, () => allow);
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, extraOpenAiProviders: new Set(['second']) });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    const bind = (id: string) => registerSessionSubscriptionAccount('native-session', {
      id, configDir: '/tmp/native-account', assertCurrent: () => {},
      readState: async () => ({ authenticated: true }),
    });
    cleanups.push(bind('first'));
    await host.ensureCodexProxyReady();
    const url = wsUrl(host.getCodexProxyEndpoint());
    const client = await openClientWs(url, collabHeaders);
    const closed = once(client, 'close');
    allow = false;
    if (binding === 'account') cleanups.push(bind('second'));
    else setSessionProvider('native-session', 'second');
    await closed;
    await expectUpgradeStatus(url, collabHeaders, 426);
  });

  const audioRejection = {
    type: 'invalid_request_error', code: 'unsupported_parameter', param: 'input',
    message: 'Audio input is not supported for this request.',
  };
  const audioPart = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,SUQz' };
  const toolAudio = { type: 'function_call_output', call_id: 'call_1', output: [audioPart] };
  const userAudio = { role: 'user', content: [audioPart] };

  async function startAudioReplay(event: object) {
    const upstream = await startLoopbackWsUpstream((ws, _body, count) => {
      ws.send(JSON.stringify(count === 1 ? event : { type: 'response.completed' }));
    });
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, extraOpenAiProviders: new Set(['native-loopback']) });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'native-loopback');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    return { host, upstream, endpoint: host.getCodexProxyEndpoint() };
  }

  it('does not arm HTTP recovery for a user-only audio rejection or strip the next tool result', async () => {
    const event = { type: 'error', status: 400, error: audioRejection };
    const { host, upstream, endpoint } = await startAudioReplay(event);
    const headers = { 'thread-id': 'native-root' };
    const client = await openClientWs(wsUrl(endpoint), headers);
    const model = 'gpt-5.5';
    expect(await sendAndReceiveJson(client, { type: 'response.create', model, input: [userAudio] })).toEqual(event);
    expect(host.armCodexHttpRecovery({
      sessionId: 'native-session', threadId: 'native-root', message: audioRejection.message,
    })).toBeNull();
    const response = await fetch(endpoint + '/v1/responses', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: [toolAudio] }),
    });
    expect(await response.json()).toMatchObject({ id: 'resp_http' });
    expect(upstream.httpReceived.map(body => body.input)).toEqual([withProduct([toolAudio])]);
  });

  it.each([
    { status: 429, param: 'input' },
    { status: 400, param: 'temperature' },
  ])('preserves child WS rejection status $status and param $param before recovering audio', async ({ status, param }) => {
    const event = { type: 'error', status, error: { ...audioRejection, param } };
    const { endpoint } = await startAudioReplay(event);
    const client = await openClientWs(wsUrl(endpoint), collabHeaders);
    const request = { type: 'response.create', model: 'gpt-5.5', input: [toolAudio] };
    const outcome = new Promise<unknown>(resolve => {
      client.once('message', data => resolve(JSON.parse(data.toString())));
      client.once('close', () => resolve('disconnected'));
    });
    client.send(JSON.stringify(request));
    expect(await outcome).toEqual(event);
    expect((await sendAndReceiveJson(client, request)).type).toBe('response.completed');
  });

  it.each(['same', 'user-only', 'other-model'])('checks the first HTTP replay after a child tool audio rejection (%s)', async mode => {
    const { upstream, endpoint } = await startAudioReplay({ type: 'response.failed', response: { error: audioRejection } });
    const client = await openClientWs(wsUrl(endpoint), collabHeaders);
    const model = 'gpt-5.5';
    const outcome = new Promise<string>(resolve => {
      client.once('message', () => resolve('error delivered'));
      client.once('close', () => resolve('disconnected'));
    });
    client.send(JSON.stringify({ type: 'response.create', model, input: [toolAudio] }));
    expect(await outcome).toBe('disconnected');
    const replay = async (input: unknown[], replayModel = model) => {
      const res = await fetch(endpoint + '/v1/responses', {
        method: 'POST', headers: { ...collabHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ model: replayModel, input }),
      });
      expect(await res.json()).toMatchObject({ id: 'resp_http' });
    };
    const first = mode === 'user-only' ? [userAudio] : [toolAudio];
    await replay(first, mode === 'other-model' ? 'gpt-5.4' : model);
    await replay([toolAudio]);
    const omitted = { ...toolAudio, output: [{ type: 'input_text', text: '[Audio omitted: this model does not accept audio input.]' }] };
    expect(upstream.httpReceived.map(body => body.input)).toEqual(
      mode === 'same' ? [withProduct([omitted]), withProduct([omitted])] : [withProduct(first), withProduct([toolAudio])],
    );
  });

  it.each(['error', 'response.failed'])('recovers a child %s over HTTP without downgrading its parent', async type => {
    const error = { code: 'invalid_encrypted_content', message: 'Could not verify the input' };
    const upstream = await startLoopbackWsUpstream((ws, body) => {
      ws.send(JSON.stringify(Array.isArray(body.input) && body.input.length
        ? (type === 'error' ? { type, status: 400, error } : { type, response: { error } })
        : { type: 'response.completed' }));
    });
    const received: string[] = [];
    upstream.server.removeAllListeners('request');
    upstream.server.on('request', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_retry', output: [] }));
    });
    const host = createLiveCodexHost({
      upstreamUrl: upstream.url, encryptedRetry: true, extraOpenAiProviders: new Set(['native-loopback']),
    });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'native-loopback');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const url = wsUrl(endpoint);
    const parent = await openClientWs(url, { 'thread-id': 'native-root' });
    const client = await openClientWs(url, collabHeaders);
    const request = {
      model: 'gpt-5.5',
      input: [
        { type: 'reasoning', id: 'rs_old', summary: [], encrypted_content: 'old-ciphertext' },
        { type: 'message', role: 'user', content: 'keep-me' },
      ],
    };
    const outcome = new Promise<string>(resolve => {
      client.once('message', () => resolve('error delivered'));
      client.once('close', () => resolve('disconnected'));
    });
    client.send(JSON.stringify({ type: 'response.create', ...request }));
    expect(await outcome).toBe('disconnected');
    await expectUpgradeStatus(url, collabHeaders, 426);
    const result = await fetch(endpoint + '/v1/responses', {
      method: 'POST', headers: { ...collabHeaders, 'content-type': 'application/json' }, body: JSON.stringify(request),
    });
    expect(await result.json()).toMatchObject({ id: 'resp_retry' });
    expect(received).toHaveLength(1);
    expect(received[0]).not.toContain('old-ciphertext');
    expect(received[0]).toContain('keep-me');
    const next = { type: 'response.create', model: request.model, input: [] };
    expect((await sendAndReceiveJson(parent, next)).type).toBe('response.completed');
    const sibling = await openClientWs(url, { ...collabHeaders, 'thread-id': 'sibling' });
    expect((await sendAndReceiveJson(sibling, next)).type).toBe('response.completed');
  });

  it('recovers a child response.failed larger than the capacity inspection cap over HTTP', async () => {
    const error = { code: 'invalid_encrypted_content', message: 'Could not verify the input' };
    const upstream = await startLoopbackWsUpstream((ws, body) => {
      ws.send(JSON.stringify(Array.isArray(body.input) && body.input.length
        ? {
            type: 'response.failed',
            response: {
              id: 'resp_failed',
              error,
              instructions: 'Keep the system instructions echoed by the failed response. '.repeat(1500),
              tools: [{ type: 'custom', name: 'exec', description: 'x'.repeat(16 * 1024) }],
            },
          }
        : { type: 'response.completed' }));
    });
    const received: string[] = [];
    upstream.server.removeAllListeners('request');
    upstream.server.on('request', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'resp_retry', output: [] }));
    });
    const host = createLiveCodexHost({
      upstreamUrl: upstream.url, encryptedRetry: true, extraOpenAiProviders: new Set(['native-loopback']),
    });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'native-loopback');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const url = wsUrl(endpoint);
    const client = await openClientWs(url, collabHeaders);
    const request = {
      model: 'gpt-5.5',
      input: [
        { type: 'reasoning', id: 'rs_old', summary: [], encrypted_content: 'old-ciphertext' },
        { type: 'message', role: 'user', content: 'keep-me' },
      ],
    };
    const outcome = new Promise<string>(resolve => {
      client.once('message', () => resolve('error delivered'));
      client.once('close', () => resolve('disconnected'));
    });
    client.send(JSON.stringify({ type: 'response.create', ...request }));
    expect(await outcome).toBe('disconnected');
    await expectUpgradeStatus(url, collabHeaders, 426);
    const result = await fetch(endpoint + '/v1/responses', {
      method: 'POST', headers: { ...collabHeaders, 'content-type': 'application/json' }, body: JSON.stringify(request),
    });
    expect(await result.json()).toMatchObject({ id: 'resp_retry' });
    expect(received).toHaveLength(1);
    expect(received[0]).not.toContain('old-ciphertext');
    expect(received[0]).toContain('keep-me');
  });

  it.each([
    { encryptedRetry: false, code: 'invalid_encrypted_content' },
    { encryptedRetry: true, code: 'invalid_api_key' },
  ])('passes through $code with encryptedRetry=$encryptedRetry and keeps WS available', async ({ encryptedRetry, code }) => {
    const event = { type: 'error', error: { code } };
    const upstream = await startLoopbackWsUpstream(ws => ws.send(JSON.stringify(event)));
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, encryptedRetry });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    const url = wsUrl(host.getCodexProxyEndpoint());
    const client = await openClientWs(url, collabHeaders);
    const request = { type: 'response.create', model: 'gpt-5.5', input: [] };
    expect(await sendAndReceiveJson(client, request)).toEqual(event);
    const closed = once(client, 'close');
    client.close();
    await closed;
    const retry = await openClientWs(url, collabHeaders);
    expect(await sendAndReceiveJson(retry, request)).toEqual(event);
  });

  it('keeps full and incremental native collab frames on one socket and observes the child model', async () => {
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({ upstreamUrl: upstream.url, fastAllowed: () => false });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    await host.ensureCodexProxyReady();
    const client = await openClientWs(wsUrl(host.getCodexProxyEndpoint()), collabHeaders);
    const request = { type: 'response.create', model: 'gpt-5.5', service_tier: 'priority', reasoning: { effort: 'high' } };
    const first = await sendAndReceiveJson(client, { ...request, input: [{ role: 'user', content: 'hello' }] });
    expect(first.type).toBe('response.completed');
    expect(host.getObservedCodexSubagentIdentity('native-child')).toEqual({ model: 'gpt-5.5', reasoningEffort: 'high' });
    expect(host.getObservedCodexSubagentIdentity('native-root')).toBeUndefined();
    const input = [{ type: 'function_call_output', call_id: 'call_1', output: 'result' }];
    const second = await sendAndReceiveJson(client, { ...request, input, previous_response_id: 'resp_1' });
    expect(second.type).toBe('response.completed');
    expect(upstream.upstreamSockets.size).toBe(1);
    expect(upstream.received).toMatchObject([
      { model: 'gpt-5.5', service_tier: 'default' },
      { previous_response_id: 'resp_1', input, service_tier: 'default' },
    ]);
    const closed = once(client, 'close');
    setSessionProvider('native-session', 'other');
    await closed;
    await expectUpgradeStatus(wsUrl(host.getCodexProxyEndpoint()), collabHeaders, 426);
  });

  it('keeps unverified and separately routed children on HTTP', async () => {
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    host.setCodexProxyAuthInjection('oauth-bearer');
    await host.ensureCodexProxyReady();
    const url = wsUrl(host.getCodexProxyEndpoint());
    await expectUpgradeStatus(url, collabHeaders, 426);
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    host.registerComposed('other-session', 'other-root', 'prompt');
    await expectUpgradeStatus(url, { ...collabHeaders, 'thread-id': 'other-root' }, 426);
    await expectUpgradeStatus(url, { ...collabHeaders, 'thread-id': 'native-root' }, 426);
    const releasePool = bindPoolExecutionRoute('native-session', {
      providerId: 'openai', connectionId: 'api-key', captureTurnRejection: () => undefined, assertCurrent: () => {},
    });
    cleanups.push(releasePool);
    await expectUpgradeStatus(url, { ...collabHeaders, 'thread-id': 'pool-child' }, 426);
    releasePool();
    const route = { providerId: 'xd', catalogModel: 'routed', reasoningEffort: null };
    host.registerComposed('native-session', 'native-root', 'prompt', { smartSubagentRoutes: [route] });
    await expectUpgradeStatus(url, collabHeaders, 426);
    host.registerComposed('native-session', 'native-root', 'prompt', { subagentRoute: route });
    await expectUpgradeStatus(url, { ...collabHeaders, 'thread-id': 'forced-child' }, 426);
    const hosted = bindHostedSessionProvider('hosted-session', 'openai', () => true);
    cleanups.push(() => hosted.release());
    host.registerComposed('hosted-session', 'hosted-root', 'prompt');
    await expectUpgradeStatus(url, { ...collabHeaders, 'x-codex-parent-thread-id': 'hosted-root', 'thread-id': 'hosted-child' }, 426);
    expect(upstream.upstreamSockets.size).toBe(0);
  });

  it('rejects gateway frames and checks the account on send without polling on deltas', async () => {
    let checks = 0;
    let checksAtDispatch = -1;
    const upstream = await startLoopbackWsUpstream(ws => {
      checksAtDispatch = checks;
      ws.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'hello' }));
    });
    const host = createLiveCodexHost({ upstreamUrl: upstream.url });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    let valid = true;
    const release = registerSessionSubscriptionAccount('native-session', {
      id: 'native-account',
      configDir: '/tmp/native-account',
      assertCurrent: () => {
        checks++;
        if (!valid) throw new Error('expired');
      },
      readState: async () => ({ authenticated: true }),
    });
    cleanups.push(release);
    await host.ensureCodexProxyReady();
    const url = wsUrl(host.getCodexProxyEndpoint());
    const gateway = await openClientWs(url, collabHeaders);
    const rejected = once(gateway, 'close');
    gateway.send(JSON.stringify({ type: 'response.create', model: 'codex/gpt-5.5', input: [] }));
    await rejected;
    expect(upstream.received).toEqual([]);
    const client = await openClientWs(url, collabHeaders);
    const checksAfterUpgrade = checks;
    const delta = await sendAndReceiveJson(client, { type: 'response.create', model: 'gpt-5.5', input: [] });
    expect(delta.delta).toBe('hello');
    expect(checksAtDispatch).toBeGreaterThan(checksAfterUpgrade);
    expect(checks).toBe(checksAtDispatch);
    const closed = once(client, 'close');
    valid = false;
    await expectUpgradeStatus(url, { ...collabHeaders, 'thread-id': 'new-child' }, 426);
    release();
    await closed;
    expect(upstream.received).toHaveLength(1);
  });

  it('rechecks the native route after an asynchronous frame transform', async () => {
    let fitting = false;
    const upstream = await startLoopbackWsUpstream();
    const host = createLiveCodexHost({
      upstreamUrl: upstream.url,
      onFitRequest: async () => {
        fitting = true;
        host.registerComposed('native-session', 'native-root', 'prompt', {
          subagentRoute: { providerId: 'xd', catalogModel: 'routed', reasoningEffort: null },
        });
      },
    });
    host.setCodexProxyAuthInjection('oauth-bearer');
    setSessionProvider('native-session', 'openai');
    host.registerComposed('native-session', 'native-root', 'prompt');
    expect(host.registerChildThread('native-root', 'native-child')).toBe(true);
    await host.ensureCodexProxyReady();
    const client = await openClientWs(wsUrl(host.getCodexProxyEndpoint()), collabHeaders);
    const closed = once(client, 'close');
    client.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));
    await closed;
    expect(fitting).toBe(true);
    expect(upstream.received).toEqual([]);
    await expectUpgradeStatus(wsUrl(host.getCodexProxyEndpoint()), collabHeaders, 426);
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

    const envGuest = registerGuestProviderRoute('guest-env', 'openai', async () => true);
    cleanups.push(() => envGuest.release());
    await host.ensureCodexCustomContextProxyReady('scope-env', 'env-key', [], 'openai', 'guest-env');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-env')), authHeaders, 426);

    const customGuest = registerGuestProviderRoute('guest-custom', 'shared-a', async () => true);
    cleanups.push(() => customGuest.release());
    await host.ensureCodexCustomContextProxyReady('scope-custom', 'oauth-bearer', [], 'shared-a', 'guest-custom');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-custom')), authHeaders, 426);

    const openaiGuest = registerGuestProviderRoute('guest-oa', 'openai', async () => true);
    cleanups.push(() => openaiGuest.release());
    host.registerComposed('guest-oa', 'guest-oa-thread', 'prompt');
    host.registerComposed('other-session', 'other-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('scope-oa', 'oauth-bearer', [], 'openai', 'guest-oa');
    const guestEndpoint = host.getCodexCustomContextProxyEndpoint('scope-oa');

    await expectUpgradeStatus(wsUrl(guestEndpoint), { 'thread-id': 'guest-oa-thread' }, 403);
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'other-thread' }, 426);
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'child-t', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'guest-oa-thread' }, 426);
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guard-t', 'x-openai-subagent': 'guardian', 'x-codex-parent-thread-id': 'guest-oa-thread' }, 426);
    await expectUpgradeStatus(wsUrl(guestEndpoint, `${CODEX_CUSTOM_PROVIDER_ROUTE_ROOT}/0123456789abcdef0123/responses`), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);
    const releasePool = bindPoolExecutionRoute('guest-oa', {
      providerId: 'openai',
      connectionId: 'official-key',
      captureTurnRejection: () => undefined,
      assertCurrent: () => {},
    });
    cleanups.push(() => releasePool());
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);
    releasePool();

    const activeForRecovery = await openClientWs(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' });
    const recoveryClosed = once(activeForRecovery, 'close');
    expect(host.armCodexHttpRecovery({
      sessionId: 'guest-oa',
      threadId: 'guest-oa-thread',
      message: 'This request does not support user-supplied input item IDs.',
    })).toBe('responses_input_item_ids_unsupported');
    await recoveryClosed;
    await expectUpgradeStatus(wsUrl(guestEndpoint), { ...authHeaders, 'thread-id': 'guest-oa-thread' }, 426);

    await host.ensureCodexCustomContextProxyReady('scope-unreg', 'oauth-bearer', [], 'openai', 'unregistered-guest');
    await expectUpgradeStatus(wsUrl(host.getCodexCustomContextProxyEndpoint('scope-unreg')), authHeaders, 426);
  });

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

    await fitStarted;
    modelAllowed = false;
    releaseFit();
    await closed;

    expect(upstream.received).toHaveLength(0);
    await expectUpgradeStatus(wsUrl(endpoint), { 'thread-id': threadId }, 426);
  });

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

    const preRevoked = bindHostedSessionProvider('pre-revoked-owner', 'openai', () => true);
    host.registerComposed('pre-revoked-owner', 'pre-revoked-thread', 'prompt');
    preRevoked.release();
    await expectUpgradeStatus(wsUrl(sharedEndpoint), { 'thread-id': 'pre-revoked-thread' }, 426);

    const liveOwner = bindHostedSessionProvider('auth-switch-owner', 'openai', () => true);
    cleanups.push(() => liveOwner.release());
    host.registerComposed('auth-switch-owner', 'auth-switch-thread', 'prompt');
    const ownerWs = await openClientWs(wsUrl(sharedEndpoint), { 'thread-id': 'auth-switch-thread' });
    host.setCodexProxyAuthInjection('env-key');
    const ownerClosed = once(ownerWs, 'close');
    ownerWs.send(JSON.stringify({ type: 'response.create', model: 'gpt-5.5', input: [] }));
    await ownerClosed;
    expect(upstream.received).toHaveLength(0);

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

  it('observes served model and guest usage through live openai-chat and anthropic-messages local bridges', async () => {
    const chatProvider = buildUserProvider({
      id: 'custom-chat-bridge',
      name: 'Custom Chat Bridge',
      runtimes: {
        codex: {
          baseUrl: 'https://chat-bridge.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        },
      },
    });
    const anthropicProvider = buildUserProvider({
      id: 'custom-anthropic-bridge',
      name: 'Custom Anthropic Bridge',
      runtimes: {
        codex: {
          baseUrl: 'https://anthropic-bridge.example',
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
        },
      },
    });
    setCustomProviders([chatProvider, anthropicProvider]);
    setCustomProviderKeyReader(() => 'fixture-bridge-key');

    const chatSse = [
      { id: 'chatcmpl_1', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
      {
        id: 'chatcmpl_1',
        model: 'deepseek-v4.1-flash',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 200, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 60 } },
      },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
    const anthropicSse = [
      ['message_start', {
        type: 'message_start',
        message: {
          id: 'msg_bridge_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5-20261101',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 50, cache_read_input_tokens: 80, cache_creation_input_tokens: 20, output_tokens: 1 },
        },
      }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }],
      ['message_stop', { type: 'message_stop' }],
    ].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

    const host = createLiveCodexHost({
      upstreamUrl: 'http://127.0.0.1:2',
      outboundFetch: async (input) => {
        const url = String(input);
        if (url.startsWith('https://chat-bridge.example')) {
          return new Response(chatSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.startsWith('https://anthropic-bridge.example')) {
          return new Response(anthropicSse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(null, { status: 404 });
      },
    });
    host.setCodexProxyAuthInjection('env-key');
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();

    const chatResolve = registerUsagePricing('bridge-chat-session', true);
    const anthropicResolve = registerUsagePricing('bridge-anthropic-session', true);
    cleanups.push(() => {
      clearUsagePricing('bridge-chat-session');
      clearUsagePricing('bridge-anthropic-session');
    });

    setSessionProvider('bridge-chat-session', 'custom-chat-bridge');
    host.registerComposed('bridge-chat-session', 'bridge-chat-thread', 'prompt');
    const chatRes = await fetch(`${endpoint}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'bridge-chat-thread' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: [{ role: 'user', content: 'hi' }] }),
    });
    expect(chatRes.status).toBe(200);
    await chatRes.text();
    expect(chatResolve({ threadId: 'bridge-chat-thread', inputTokens: 200, outputTokens: 45, cacheReadTokens: 60 }))
      .toEqual({ model: 'deepseek-v4.1-flash', requestedAt: expect.any(Number) });

    setSessionProvider('bridge-anthropic-session', 'custom-anthropic-bridge');
    host.registerComposed('bridge-anthropic-session', 'bridge-anthropic-thread', 'prompt');
    const anthropicRes = await fetch(`${endpoint}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'bridge-anthropic-thread' },
      body: JSON.stringify({ model: 'claude-sonnet-5-5', stream: true, input: [{ role: 'user', content: 'hi' }] }),
    });
    expect(anthropicRes.status).toBe(200);
    await anthropicRes.text();
    expect(anthropicResolve({ threadId: 'bridge-anthropic-thread', inputTokens: 150, outputTokens: 25, cacheReadTokens: 80 }))
      .toEqual({ model: 'claude-sonnet-5-5-20261101', requestedAt: expect.any(Number) });

    const guestUsageSamples: GuestRequestUsage[] = [];
    const guest = registerGuestProviderRoute(
      'guest-bridge-session',
      'custom-chat-bridge',
      async (model) => model === 'deepseek-chat',
      () => true,
      undefined,
      (sample) => guestUsageSamples.push(sample),
    );
    cleanups.push(() => guest.release());
    setSessionProvider('guest-bridge-session', 'custom-chat-bridge');
    host.registerComposed('guest-bridge-session', 'guest-bridge-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('guest-bridge-scope', 'env-key', [], 'custom-chat-bridge', 'guest-bridge-session');
    const guestEndpoint = host.getCodexCustomContextProxyEndpoint('guest-bridge-scope');
    const guestRes = await fetch(`${guestEndpoint}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': 'guest-bridge-thread' },
      body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: [{ role: 'user', content: 'hi' }] }),
    });
    expect(guestRes.status).toBe(200);
    await guestRes.text();
    expect(guestUsageSamples).toEqual([
      { model: 'deepseek-chat', inputTokens: 140, outputTokens: 45, cacheReadTokens: 60, cacheCreateTokens: 0 },
    ]);
  });

  it('forwards an authorized pooled guest compaction through the granted connection and refuses every other route', async () => {
    const forwarded: Array<{ method?: string; url?: string; authorization?: string; model?: unknown }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        forwarded.push({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          model: JSON.parse(Buffer.concat(chunks).toString('utf8')).model,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ output: [] }));
      });
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    cleanups.push(async () => {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    });
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    setCustomProviders([buildUserProvider({
      id: 'official-key',
      name: 'Official key',
      runtimes: { codex: { baseUrl: `${upstreamUrl}/v1`, wireProtocol: 'openai-responses', models: [
        { id: 'pool-model', name: 'Pool model' },
        { id: 'foreign-model', name: 'Foreign model' },
      ] } },
    })]);
    setCustomProviderKeyReader(() => 'fixture-pool-key');
    cleanups.push(() => setCustomProviderKeyReader(() => null));

    let modelGranted = true;
    let connectionCurrent = true;
    const guest = registerGuestProviderRoute('pooled-guest', 'openai', async (model) => modelGranted && model === 'pool-model', () => true);
    cleanups.push(() => guest.release());
    const releasePool = bindPoolExecutionRoute('pooled-guest', {
      providerId: 'openai',
      connectionId: 'official-key',
      captureTurnRejection: () => undefined,
      assertCurrent() { if (!connectionCurrent) throw new Error('retired credential'); },
    });
    cleanups.push(() => releasePool());

    const host = createLiveCodexHost({ upstreamUrl: 'http://127.0.0.1:2' });
    host.registerComposed('pooled-guest', 'pooled-thread', 'prompt');
    host.registerComposed('other-session', 'other-thread', 'prompt');
    await host.ensureCodexCustomContextProxyReady('pooled-scope', 'env-key', [], 'official-key', 'pooled-guest');
    const endpoint = host.getCodexCustomContextProxyEndpoint('pooled-scope');

    const send = (path: string, { model = 'pool-model', thread = 'pooled-thread', method = 'POST' } = {}) =>
      fetch(`${endpoint}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(thread ? { 'thread-id': thread } : {}) },
        body: JSON.stringify({ model, input: [{ type: 'message', role: 'user', content: 'summarize' }] }),
      });
    const forwardedRequest = (url: string) => ({ method: 'POST', url, authorization: 'Bearer fixture-pool-key', model: 'pool-model' });

    const sampled = await send('/v1/responses');
    expect(sampled.status).toBe(200);
    await sampled.text();
    expect(forwarded).toEqual([forwardedRequest('/v1/responses')]);

    const compacted = await send('/v1/responses/compact');
    expect(compacted.status).toBe(200);
    expect(await compacted.json()).toEqual({ output: [] });
    expect(forwarded).toEqual([forwardedRequest('/v1/responses'), forwardedRequest('/v1/responses/compact')]);

    const refusals: Array<[string, Parameters<typeof send>]> = [
      ['compaction path inside a query', ['/v1/models?next=/responses/compact']],
      ['path below compaction', ['/v1/responses/compact/items']],
      ['trailing slash after responses', ['/v1/responses/']],
      ['trailing slash after compaction', ['/v1/responses/compact/']],
      ['unrelated path', ['/v1/embeddings']],
      ['non-POST compaction', ['/v1/responses/compact', { method: 'PUT' }]],
      ['compaction without a task identity', ['/v1/responses/compact', { thread: '' }]],
      ['compaction from another session', ['/v1/responses/compact', { thread: 'other-thread' }]],
      ['compaction for an ungranted model', ['/v1/responses/compact', { model: 'foreign-model' }]],
    ];
    for (const [label, args] of refusals) {
      const response = await send(...args);
      const body = await response.json() as { error?: { code?: string } };
      expect({ label, status: response.status, code: body.error?.code })
        .toEqual({ label, status: 403, code: 'shared_provider_only' });
    }

    modelGranted = false;
    expect((await send('/v1/responses/compact')).status).toBe(403);
    modelGranted = true;
    connectionCurrent = false;
    expect((await send('/v1/responses/compact')).status).toBe(403);
    expect(forwarded).toHaveLength(2);
  });
});
