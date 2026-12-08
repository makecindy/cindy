import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { BUNDLED_CATALOG, buildUserProvider, type Catalog } from '@cindy/model-providers';
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ upstream: '', catalog: undefined as Catalog | undefined }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyGateway: true }) }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace() {}, debug() {}, info() {}, warn() {}, error() {} }),
  getLogLevel: () => 'info',
  getLogDir: tmpdir,
}));
vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return { getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key] };
});
vi.mock('../../model-access/effectiveEndpoint.js', () => ({ effectiveXdGatewayBaseUrl: () => fixture.upstream }));
vi.mock('../codex-gateway-config.desktop.js', async importOriginal => ({
  ...await importOriginal<typeof import('../codex-gateway-config.desktop.js')>(),
  get CODEX_OAUTH_UPSTREAM() { return fixture.upstream; },
}));
vi.mock('../outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: () => null }));
vi.mock('../silent-encrypted-retry-store.js', () => ({ readSilentEncryptedRetrySettings: () => ({ enabled: false }) }));
vi.mock('../active-catalog.js', async importOriginal => ({
  ...await importOriginal<typeof import('../active-catalog.js')>(),
  getActiveCatalog: () => {
    if (!fixture.catalog) throw new Error('Fixture catalog not configured');
    return fixture.catalog;
  },
}));

// Loading the proxy module graph dominates wall time; keep it out of each test's own timeout.
beforeAll(async () => {
  await Promise.all([
    import('../session-provider-store.js'),
    import('../codex-proxy-host.desktop.js'),
    import('../codex-custom-provider-route.js'),
  ]);
}, 120_000);

it('explains built-in hosted model refusal and preserves custom and local behavior', async () => {
  const forwarded: string[] = [];
  let withdrawn = false;
  const api = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const { model } = JSON.parse(Buffer.concat(parts).toString('utf8'));
    forwarded.push(model);
    res.writeHead(!withdrawn || model === 'synthetic-healthy' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ syntheticUpstream: true }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  onTestFinished(async () => {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  });
  fixture.upstream = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const healthy = { ...openai.models.codex![0]!, id: 'synthetic-healthy' };
  const retired = { ...healthy, id: 'synthetic-retired' };
  const routing = openai.routing.codex!;
  const builtin = { ...openai, models: { codex: [healthy, retired] },
    routing: { codex: { ...routing, upstream: fixture.upstream } } };
  const custom = buildUserProvider({ id: 'synthetic-custom', name: 'Synthetic custom', runtimes: {
    codex: { baseUrl: fixture.upstream, wireProtocol: 'openai-responses', supportsImageGeneration: true,
      models: [{ id: retired.id, name: retired.id }] },
  } });
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [builtin, custom] };
  const sessions = await import('../session-provider-store.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
  const [customRoute] = deriveCodexCustomProviderRoutes(fixture.catalog);
  expect(customRoute?.providerId).toBe(custom.id);
  proxy.setCodexAppliedCustomProviderRoutes([customRoute!]);
  proxy.setCodexProxyAuthInjection('oauth-bearer');
  proxy.setCodexProxyGatewayKeyReader(() => null);
  sessions.setSessionProvider('local-session', 'openai');
  const hosted = sessions.bindHostedSessionProvider('hosted-session', 'openai', () => true);
  const customHosted = sessions.bindHostedSessionProvider('custom-session', custom.id, () => true);
  proxy.registerComposed('local-session', 'local-thread', '');
  proxy.registerComposed('hosted-session', 'hosted-thread', '');
  proxy.registerComposed('custom-session', 'custom-thread', '');
  try {
    await proxy.ensureCodexProxyReady();
    expect(proxy.isCodexProxyHandleReady()).toBe(true);
    const endpoint = proxy.getCodexProxyEndpoint();
    expect(new URL(endpoint).hostname).toBe('127.0.0.1');
    const send = (thread: string, model: string, path = '/responses') => fetch(new URL(path, endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'thread-id': thread, authorization: 'Bearer synthetic' },
      body: JSON.stringify({ model, input: 'fixture' }),
      signal: AbortSignal.timeout(4000),
    });
    for (const thread of ['local-thread', 'hosted-thread']) {
      const offered = await send(thread, retired.id);
      expect(offered.status).toBe(200);
      await offered.json();
    }
    fixture.catalog = { ...fixture.catalog, providers: [
      { ...builtin, models: { codex: [healthy] } },
      { ...custom, models: { codex: [] } },
    ] };
    withdrawn = true;

    const denied = await send('hosted-thread', retired.id);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('cache-control')).toBe('no-store');
    expect(await denied.json()).toEqual({ error: {
      type: 'invalid_request_error',
      code: 'remote_model_not_allowed',
      message: 'This model is not available for this remote task.',
    } });

    for (const path of ['/responses', `/_cindy/custom-provider/${customRoute!.routeId}/responses`]) {
      const customDenied = await send('custom-thread', retired.id, path);
      expect(customDenied.status).toBe(403);
      expect(await customDenied.json()).toEqual({ error: {
        type: 'invalid_request_error',
        code: 'remote_model_not_allowed',
        message: 'This custom Provider route is unavailable.',
      } });
    }

    const healthyResult = await send('hosted-thread', healthy.id);
    expect(healthyResult.status).toBe(200);
    expect(await healthyResult.json()).toEqual({ syntheticUpstream: true });

    const localResult = await send('local-thread', retired.id);
    expect(localResult.status).toBe(404);
    expect(await localResult.json()).toEqual({ syntheticUpstream: true });
    expect(forwarded).toEqual([retired.id, retired.id, healthy.id, retired.id]);
  } finally {
    await proxy.disposeCodexProxy();
    hosted.release();
    customHosted.release();
    sessions.clearSessionProvider('local-session');
  }
}, 15_000);

// #9197: a device-hosted Codex task in Auto sends its Guardian review as `codex-auto-review`. The hosted
// model check must authorize the task's registered main model, never the placeholder itself, and must
// keep refusing when nothing is registered or the registered model is not offered by the provider.
it('authorizes hosted Guardian reviews only through the registered main model', async () => {
  const forwarded: string[] = [];
  const api = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    forwarded.push(JSON.parse(Buffer.concat(parts).toString('utf8')).model);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ syntheticUpstream: true }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  onTestFinished(async () => {
    api.closeAllConnections();
    await new Promise<void>(resolve => api.close(() => resolve()));
  });
  fixture.upstream = 'http://127.0.0.1:' + (api.address() as AddressInfo).port;
  const openai = BUNDLED_CATALOG.providers.find(provider => provider.id === 'openai')!;
  const main = { ...openai.models.codex![0]!, id: 'synthetic-main' };
  const builtin = { ...openai, models: { codex: [main] },
    routing: { codex: { ...openai.routing.codex!, upstream: fixture.upstream } } };
  const custom = buildUserProvider({ id: 'synthetic-reviewer-custom', name: 'Synthetic custom', runtimes: {
    codex: { baseUrl: fixture.upstream, wireProtocol: 'openai-responses', models: [{ id: main.id, name: main.id }] },
  } });
  fixture.catalog = { ...BUNDLED_CATALOG, modelRegistry: undefined, providers: [builtin, custom] };
  const sessions = await import('../session-provider-store.js');
  const proxy = await import('../codex-proxy-host.desktop.js');
  proxy.setCodexProxyAuthInjection('oauth-bearer');
  proxy.setCodexProxyGatewayKeyReader(() => null);
  const nativeHosted = sessions.bindHostedSessionProvider('native-review-session', 'openai', () => true);
  const customHosted = sessions.bindHostedSessionProvider('custom-review-session', custom.id, () => true);
  proxy.registerComposed('native-review-session', 'native-review-thread', '');
  proxy.registerComposed('custom-review-session', 'custom-review-thread', '');
  try {
    await proxy.ensureCodexProxyReady();
    const endpoint = proxy.getCodexProxyEndpoint();
    const review = (parentThreadId: string) => fetch(new URL('/responses', endpoint), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'thread-id': `${parentThreadId}-guardian`,
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': parentThreadId,
        authorization: 'Bearer synthetic',
      },
      body: JSON.stringify({ model: 'codex-auto-review', input: 'fixture' }),
      signal: AbortSignal.timeout(4000),
    });
    const refusal = async (response: Response) => ({ status: response.status, code: (await response.json()).error?.code });

    // Nothing registered: the placeholder is never authorized on its own.
    expect(await refusal(await review('native-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });
    expect(await refusal(await review('custom-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });

    // Registered model that the provider does not offer: still refused.
    proxy.registerReviewerRouteContext('custom-review-session', 'custom-review-thread', 'synthetic-unlisted');
    expect(await refusal(await review('custom-review-thread'))).toEqual({ status: 403, code: 'remote_model_not_allowed' });
    expect(forwarded).toEqual([]);

    // Registered offered model: native OpenAI keeps its native reviewer, a custom provider reviews with the main model.
    proxy.registerReviewerRouteContext('native-review-session', 'native-review-thread', main.id);
    proxy.registerReviewerRouteContext('custom-review-session', 'custom-review-thread', main.id);
    for (const thread of ['native-review-thread', 'custom-review-thread']) {
      const allowed = await review(thread);
      expect(allowed.status).toBe(200);
      await allowed.json();
    }
    expect(forwarded).toEqual(['codex-auto-review', main.id]);
  } finally {
    await proxy.disposeCodexProxy();
    proxy.unregister('native-review-session');
    proxy.unregister('custom-review-session');
    nativeHosted.release();
    customHosted.release();
  }
}, 15_000);
