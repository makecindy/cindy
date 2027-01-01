import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

vi.mock('../../mcp-integrations/codexEnvironment.desktop.js', () => ({
  hasAttestedCodexDescendantMcpContext: () => false,
  canCodexDescendantCallGhost: async () => false,
  getAttestedCodexDescendantWorkingDir: () => undefined,
}));
vi.mock('../../mcp-integrations/ghost.desktop.js', () => ({
  isAgentPluginToolAvailableByInstance: () => false,
}));
vi.mock('../../maker-ipc/botAuthorizationHost.js', () => ({
  isBotAuthorizationSession: async () => false,
}));

const proxyUpstream = vi.hoisted(() => ({ url: '' }));
const proxyLogger = vi.hoisted(() => ({
  trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));

vi.mock('node:https', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:https')>()),
  request(options: import('node:http').RequestOptions, callback: (res: IncomingMessage) => void) {
    return httpRequest(
      {
        ...options,
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: new URL(proxyUpstream.url).port,
        agent: false,
      },
      callback,
    );
  },
}));

vi.mock('../silent-encrypted-retry-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../silent-encrypted-retry-store.js')>()),
  readSilentEncryptedRetrySettings: () => ({ enabled: true }),
}));

vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => {
    throw new Error('Unexpected standby-share mutation in proxy test');
  },
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => '/tmp/cindy-codex-subagent-collab-test'),
    getAppPath: vi.fn(() => process.cwd()),
  },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../logger.js', () => {
  return {
    createLogger: () => proxyLogger,
    getLogLevel: () => 'info',
    getLogDir: () => '/tmp/cindy-codex-subagent-collab-test/logs',
  };
});
vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return {
    getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key],
  };
});
vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => TEST_XD_GATEWAY_BASE_URL };
});
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>();
  return {
    ...actual,
    createAnthropicCompatProxy: (opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        resolveOutboundProxy: () => null,
        resolveWebSocketUpstream: (ctx) =>
          opts.resolveWebSocketUpstream?.(ctx) ? proxyUpstream.url : null,
      }),
  };
});

import { setActiveCatalog } from '../active-catalog.js';
import {
  disposeCodexProxy,
  ensureCodexProxyReady,
  getCodexProxyEndpoint,
  registerChildThread,
  registerComposed,
  registerReviewerRouteContext,
  setCodexProxyAuthInjection,
  setCodexProxyGatewayKeyReader,
  unregister,
} from '../codex-proxy-host.desktop.js';
import { setCustomProviderKeyReader } from '../provider-route.js';
import { removeSessionModelInterface } from '../session-model-interface.js';
import { clearSessionProvider, setSessionProvider } from '../session-provider-store.js';

interface CapturedRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function postResponses(
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      `${getCodexProxyEndpoint()}/responses`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        void readBody(res).then(
          (text) => resolve({ status: res.statusCode ?? 0, body: text }),
          reject,
        );
      },
    );
    req.once('error', reject);
    req.end(JSON.stringify(body));
  });
}

const productInstructions = {
  type: 'message',
  role: 'developer',
  content: [{ type: 'input_text', text: 'PRODUCT_PROMPT' }],
};

function makeByokProvider(
  id: string,
  upstream: string,
  models: Array<{ id: string; name: string; efforts?: string[] }>,
) {
  return {
    id,
    name: 'Org BYOK Gateway',
    source: 'organization',
    agents: ['codex'],
    auth: { method: 'apiKey' },
    routing: {
      codex: {
        wireProtocol: 'openai-responses',
        upstream,
        authStrategy: 'api-key-header',
        modelIdRewrite: { stripPrefix: 'byok-' },
      },
    },
    models: {
      codex: models.map((model) => ({
        id: model.id,
        name: model.name,
        efforts: model.efforts ?? ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      })),
    },
  };
}

function makeOAuthProvider(id: string, upstream: string) {
  return {
    id,
    name: 'OpenAI Subscription',
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'oauth' },
    routing: {
      codex: {
        wireProtocol: 'openai-responses',
        upstream,
        authStrategy: 'oauth-passthrough',
      },
    },
    models: {
      codex: [
        { id: 'gpt-6-luna', name: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
    },
  };
}

afterEach(async () => {
  await disposeCodexProxy();
  proxyLogger.info.mockClear();
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviderKeyReader(() => null);
  setCodexProxyGatewayKeyReader(() => null);
});

describe('Codex subagent model alignment and cross-channel agent_message encryption', () => {
  it('aligns unprefixed and unoffered collab subagent models on a prefixed BYOK provider across turns and depth-2 children', async () => {
    const captured: CapturedRequest[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_ok', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxyUpstream.url = `http://127.0.0.1:${port}`;
    const byokUpstream = `https://llm-api.example.invalid/v1`;

    const initialParentModel = 'byok-openai-codex/gpt-6-luna';
    const newParentModel = 'byok-openai-codex/gpt-6.2-sol';
    const provider = makeByokProvider('byok-org-gateway', byokUpstream, [
      { id: initialParentModel, name: 'GPT-6 Luna', efforts: ['medium', 'high'] },
      { id: newParentModel, name: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'] },
    ]);
    const setGatewayCatalog = (disableInitialModel = false) => setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, {
        ...provider,
        models: { codex: provider.models.codex.map(model => ({
          ...model, disabled: disableInitialModel && model.id === initialParentModel,
        })) },
      } as never],
    });
    setGatewayCatalog();
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-org-gateway' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('provider-oauth');
    await ensureCodexProxyReady();

    const sessionId = 'session-byok-align';
    setSessionProvider(sessionId, 'byok-org-gateway');
    registerComposed(sessionId, 'parent-thread', 'PRODUCT_PROMPT');
    registerReviewerRouteContext(sessionId, 'parent-thread', 'byok-openai-codex/gpt-6-luna');

    try {
      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [] },
          { 'thread-id': 'parent-thread' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');

      expect(
        (await postResponses(
          { model: 'gpt-6-luna', reasoning: { effort: 'low' }, input: [] },
          {
            'thread-id': 'child-bare-same',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-thread',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');
      expect(captured.at(-1)?.body.reasoning).toEqual({ effort: 'medium' });

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', reasoning: { effort: 'low' }, input: [] },
          {
            'thread-id': 'child-unoffered',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-thread',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');
      expect(captured.at(-1)?.body.reasoning).toEqual({ effort: 'medium' });

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          { 'thread-id': 'child-unoffered' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');

      expect(
        (await postResponses(
          { model: 'gpt-6.2-sol', input: [] },
          {
            'thread-id': 'child-same-namespace',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-thread',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');

      const unofferedModel = 'gpt-5.6-luna';
      const childHistory = [
        { type: 'reasoning', summary: [], encrypted_content: 'gAAAA_CHILD_REASONING' },
        { type: 'compaction', encrypted_content: 'gAAAA_CHILD_COMPACTION' },
      ];
      expect((await postResponses({ model: newParentModel, input: [] }, {
        'thread-id': 'parent-thread',
      })).status).toBe(200);
      expect((await postResponses({ model: unofferedModel, input: childHistory }, {
        'thread-id': 'child-unoffered',
      })).status).toBe(200);
      expect(captured.at(-1)?.body).toMatchObject({
        model: 'openai-codex/gpt-6-luna',
        input: [productInstructions, ...childHistory],
      });
      expect((await postResponses({ model: unofferedModel, input: [] }, {
        'thread-id': 'child-after-parent-switch',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'parent-thread',
      })).status).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');
      setGatewayCatalog(true);
      const beforeUnavailable = captured.length;
      expect((await postResponses({ model: unofferedModel, input: childHistory }, {
        'thread-id': 'child-unoffered',
      })).status).toBe(503);
      expect(captured).toHaveLength(beforeUnavailable);
      setGatewayCatalog();
      expect((await postResponses({ model: newParentModel, input: [] }, {
        'thread-id': 'child-unoffered',
      })).status).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');
      expect((await postResponses({ model: unofferedModel, input: [] }, {
        'thread-id': 'child-unoffered',
      })).status).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');

      expect(
        (await postResponses(
          { model: 'openai-codex/gpt-6-luna', input: [] },
          {
            'thread-id': 'child-stripped-prefix',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-thread',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'grandchild-thread',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'child-same-namespace',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');

      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6.2-sol', input: [] },
          {
            'thread-id': 'child-exact-catalog',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-thread',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');
    } finally {
      unregister(sessionId);
      clearSessionProvider(sessionId);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('preserves locked subagent overrides, matching smart routes, and native ChatGPT OAuth subagents', async () => {
    const captured: CapturedRequest[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_ok', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxyUpstream.url = `http://127.0.0.1:${port}`;

    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers.filter((p) => p.id !== 'openai'),
        makeOAuthProvider('openai', 'https://chatgpt.com/backend-api/codex') as never,
        makeByokProvider('byok-org-gateway', 'https://llm-api.example.invalid/v1', [
          { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna' },
          { id: 'byok-qwen/qwen3.8-flash', name: 'Qwen Flash' },
        ]) as never,
      ],
    });
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-org-gateway' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('provider-oauth');
    await ensureCodexProxyReady();

    try {
      setSessionProvider('session-locked', 'byok-org-gateway');
      registerComposed('session-locked', 'parent-locked', 'PRODUCT_PROMPT', {
        subagentRoute: {
          providerId: 'byok-org-gateway',
          catalogModel: 'byok-qwen/qwen3.8-flash',
          reasoningEffort: null,
        },
      });
      registerReviewerRouteContext('session-locked', 'parent-locked', 'byok-openai-codex/gpt-6-luna');
      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'child-locked',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-locked',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('qwen/qwen3.8-flash');

      setSessionProvider('session-smart', 'byok-org-gateway');
      registerComposed('session-smart', 'parent-smart', 'PRODUCT_PROMPT', {
        smartSubagentRoutes: [
          { providerId: 'byok-org-gateway', catalogModel: 'byok-qwen/qwen3.8-flash' },
        ],
      });
      registerReviewerRouteContext('session-smart', 'parent-smart', 'byok-openai-codex/gpt-6-luna');
      expect(
        (await postResponses(
          { model: 'byok-qwen/qwen3.8-flash', input: [] },
          {
            'thread-id': 'child-smart-hit',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-smart',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('qwen/qwen3.8-flash');

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'child-smart-miss',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-smart',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');

      setSessionProvider('session-oauth', 'openai');
      registerComposed('session-oauth', 'parent-oauth', 'PRODUCT_PROMPT');
      registerReviewerRouteContext('session-oauth', 'parent-oauth', 'gpt-6-luna');
      setCodexProxyAuthInjection('oauth-bearer');
      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'child-oauth',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-oauth',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('gpt-5.6-luna');
    } finally {
      unregister('session-locked');
      clearSessionProvider('session-locked');
      unregister('session-smart');
      clearSessionProvider('session-smart');
      unregister('session-oauth');
      clearSessionProvider('session-oauth');
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it.each([
    { parent: 'byok-org/gpt-6-a', child: 'byok-org/gpt-6-b' },
    { parent: 'byok-org/fast', child: 'gpt-6' },
  ])('preserves encrypted history on the pinned GPT interface for $parent and $child', async ({ parent, child }) => {
    const received: Record<string, unknown>[] = [];
    const upstream = createServer(async (req, res) => {
      received.push(JSON.parse(await readBody(req)));
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_alias', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    proxyUpstream.url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const route = { baseUrl: proxyUpstream.url, wireProtocol: 'openai-responses' as const };
    const sessionId = 'session-pinned-wire';
    const childAlias = 'byok-org/gpt-6-b';
    const other = 'byok-org/gpt-6-c';
    const nonGpt = 'byok-org/gpt-6-non-gpt';
    const provider = buildUserProvider({
      id: 'cprov-collab-aliases',
      name: 'Aliases',
      runtimes: { codex: { ...route, models: [parent, childAlias, other, nonGpt].map(id => ({ id, name: id })) } },
    });
    const selectInterfaces = (parentWire: string, unavailable = false) => {
      const models = provider.models.codex!.map(model => ({
        ...model,
        interfaceUnavailable: unavailable && model.id === childAlias,
        selectedInterface: {
          profileId: model.id, providerId: provider.id, revision: '1', api: 'openai-responses' as const,
          wireModelId: model.id === parent ? parentWire : model.id === childAlias ? 'gpt-6' : model.id === other ? 'gpt-5.6' : 'claude-sonnet-4-6',
          route, defaults: {}, compatibility: [], preferred: true,
        },
      }));
      setActiveCatalog({
        ...BUNDLED_CATALOG,
        providers: [...BUNDLED_CATALOG.providers, { ...provider, models: { codex: models } }],
        modelRegistry: undefined,
      });
    };
    const parentHeaders = { 'thread-id': 'alias-parent' };
    const task = {
      type: 'agent_message', id: 'amsg_alias', author: '/root', recipient: '/root/worker',
      content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA_ALIAS_TASK' }],
    };
    const compaction = { type: 'compaction', encrypted_content: 'gAAAA_ALIAS_COMPACTION' };
    try {
      selectInterfaces('gpt-6');
      setCustomProviderKeyReader(id => id === provider.id ? 'synthetic-key' : null);
      setCodexProxyAuthInjection('provider-oauth');
      await ensureCodexProxyReady();
      registerComposed(sessionId, 'alias-parent', 'PRODUCT_PROMPT');
      setSessionProvider(sessionId, provider.id);
      expect((await postResponses({ model: parent, input: [] }, parentHeaders)).status).toBe(200);
      selectInterfaces('gpt-5.6');
      expect((await postResponses({ model: parent, input: [] }, parentHeaders)).status).toBe(200);
      for (const model of [child, other, nonGpt]) {
        expect((await postResponses({ model, input: [task, compaction] }, {
          'thread-id': 'alias-worker',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'alias-parent',
        })).status).toBe(200);
      }
      expect(received.map(body => body.model)).toEqual(['gpt-6', 'gpt-6', 'gpt-6', 'gpt-5.6', 'claude-sonnet-4-6']);
      expect(received[2]?.input).toEqual([productInstructions, task, compaction]);
      expect(received[3]?.input).toEqual([productInstructions, compaction]);
      expect(received[4]?.input).toEqual([
        productInstructions,
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: expect.any(String) }] },
      ]);
      expect((await postResponses({ model: childAlias, input: [] }, parentHeaders)).status).toBe(200);
      expect((await postResponses({ model: other, input: [] }, parentHeaders)).status).toBe(200);
      expect(received.at(-1)?.model).toBe('gpt-5.6');
      selectInterfaces('gpt-5.6', true);
      for (const model of [childAlias, 'gpt-6-b']) {
        expect((await postResponses({ model, input: [compaction] }, {
          'thread-id': `alias-worker-pinned-${model}`,
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'alias-parent',
        })).status).toBe(200);
        expect(received.at(-1)).toMatchObject({ model: 'gpt-6', input: [productInstructions, compaction] });
      }
    } finally {
      unregister(sessionId);
      clearSessionProvider(sessionId);
      removeSessionModelInterface(sessionId);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('proactively strips cross-channel GPT agent_message encrypted_content in both directions while preserving same-channel siblings, reasoning, and compaction', async () => {
    const captured: CapturedRequest[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_ok', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxyUpstream.url = `http://127.0.0.1:${port}`;

    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        makeByokProvider('byok-dual-channel', 'https://llm-api.example.invalid/v1?key=fixture-query-marker', [
          { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna' },
          { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
        ]) as never,
      ],
    });
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-dual-channel' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('provider-oauth');
    await ensureCodexProxyReady();

    const sessionId = 'session-cross-channel-amsg';
    setSessionProvider(sessionId, 'byok-dual-channel');
    registerComposed(sessionId, 'parent-dual', 'PRODUCT_PROMPT');

    const parentReasoning = { type: 'reasoning', id: 'rs_parent', summary: [], encrypted_content: 'gAAAA_PARENT_REASONING' };
    const parentCompaction = { type: 'compaction', id: 'cmp_parent', encrypted_content: 'gAAAA_PARENT_COMPACTION' };
    const parentNewTaskToDiffChild = {
      type: 'agent_message',
      id: 'amsg_parent_to_diff',
      author: '/root',
      recipient: '/root/app_size_analysis',
      content: [
        { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/app_size_analysis' },
        { type: 'encrypted_content', encrypted_content: 'gAAAA_PARENT_TO_DIFF_CHILD' },
      ],
    };
    const parentNewTaskToSameChild = {
      type: 'agent_message',
      id: 'amsg_parent_to_same',
      author: '/root',
      recipient: '/root/same_channel_reviewer',
      content: [
        { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/same_channel_reviewer' },
        { type: 'encrypted_content', encrypted_content: 'gAAAA_PARENT_TO_SAME_CHILD' },
      ],
    };
    const diffChildReply = {
      type: 'agent_message',
      id: 'amsg_01a2c5af-b534-75b0-92cd-f0c127908dad',
      author: '/root/app_size_analysis',
      recipient: '/root',
      content: [
        { type: 'input_text', text: 'Message Type: MESSAGE\nSender: /root/app_size_analysis' },
        { type: 'encrypted_content', encrypted_content: 'gAAAA_DIFF_CHILD_CIPHERTEXT' },
      ],
    };
    const diffChildOpaqueOnly = {
      type: 'agent_message',
      id: 'amsg_diff_opaque_only',
      author: '/root/app_size_analysis',
      recipient: '/root',
      content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA_DIFF_ONLY' }],
    };
    const sameChildReply = {
      type: 'agent_message',
      id: 'amsg_same_child_reply',
      author: '/root/same_channel_reviewer',
      recipient: '/root',
      content: [
        { type: 'input_text', text: 'Message Type: MESSAGE\nSender: /root/same_channel_reviewer' },
        { type: 'encrypted_content', encrypted_content: 'gAAAA_SAME_CHILD_CIPHERTEXT' },
      ],
    };

    try {
      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [parentReasoning, parentCompaction] },
          { 'thread-id': 'parent-dual' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [parentNewTaskToDiffChild] },
          {
            'thread-id': 'child-diff-channel',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-dual',
          },
        )).status,
      ).toBe(200);
      const diffChildSent = captured.at(-1)!.body;
      expect(captured.at(-1)?.url).toContain('key=fixture-query-marker');
      expect(proxyLogger.info).toHaveBeenCalledWith(
        expect.stringMatching(/stripped cross-channel Codex agent_message encrypted content[\s\S]*upstreamOrigin\s+: https:\/\/llm-api\.example\.invalid\n/),
      );
      expect(JSON.stringify(proxyLogger.info.mock.calls)).not.toContain('fixture-query-marker');
      expect(diffChildSent.model).toBe('gpt-5.6-luna');
      expect(diffChildSent.input).toEqual([
        productInstructions,
        {
          type: 'agent_message',
          id: 'amsg_parent_to_diff',
          author: '/root',
          recipient: '/root/app_size_analysis',
          content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/app_size_analysis' }],
        },
      ]);

      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [parentNewTaskToSameChild] },
          {
            'thread-id': 'child-same-channel',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'parent-dual',
          },
        )).status,
      ).toBe(200);
      const sameChildSent = captured.at(-1)!.body;
      expect(sameChildSent.model).toBe('openai-codex/gpt-6-luna');
      expect(sameChildSent.input).toEqual([productInstructions, parentNewTaskToSameChild]);

      expect(
        (await postResponses(
          {
            model: 'byok-openai-codex/gpt-6-luna',
            input: [parentCompaction, parentReasoning, diffChildReply, diffChildOpaqueOnly, sameChildReply],
          },
          { 'thread-id': 'parent-dual' },
        )).status,
      ).toBe(200);
      const parentSent = captured.at(-1)!.body;
      expect(parentSent.model).toBe('openai-codex/gpt-6-luna');
      expect(parentSent.input).toEqual([
        productInstructions,
        parentCompaction,
        parentReasoning,
        {
          type: 'agent_message',
          id: 'amsg_01a2c5af-b534-75b0-92cd-f0c127908dad',
          author: '/root/app_size_analysis',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nSender: /root/app_size_analysis' }],
        },
        sameChildReply,
      ]);
      expect(JSON.stringify(parentSent.input)).not.toContain('gAAAA_DIFF_CHILD_CIPHERTEXT');
      expect(JSON.stringify(parentSent.input)).not.toContain('gAAAA_DIFF_ONLY');
      expect(JSON.stringify(parentSent.input)).toContain('gAAAA_SAME_CHILD_CIPHERTEXT');
      expect(JSON.stringify(parentSent.input)).toContain('gAAAA_PARENT_REASONING');
      expect(JSON.stringify(parentSent.input)).toContain('gAAAA_PARENT_COMPACTION');

      const switchedModel = 'gpt-5.6-luna';
      expect((await postResponses(
        { model: switchedModel, input: [diffChildReply, sameChildReply] },
        { 'thread-id': 'parent-dual' },
      )).status).toBe(200);
      expect(captured.at(-1)?.body.input).toEqual([
        productInstructions,
        diffChildReply,
        { ...sameChildReply, content: sameChildReply.content.slice(0, 1) },
      ]);

      expect((await postResponses(
        { model: 'byok-openai-codex/gpt-6-luna', input: [parentNewTaskToSameChild] },
        { 'thread-id': 'child-same-channel' },
      )).status).toBe(200);
      expect(captured.at(-1)?.body.input).toEqual([productInstructions, parentNewTaskToSameChild]);

      const newTask = {
        ...parentNewTaskToDiffChild,
        id: 'amsg_after_switch',
        content: [
          { type: 'input_text', text: 'Follow up' },
          { type: 'encrypted_content', encrypted_content: 'gAAAA_AFTER_SWITCH' },
        ],
      };
      expect((await postResponses(
        { model: switchedModel, input: [parentNewTaskToDiffChild, newTask] },
        { 'thread-id': 'child-diff-channel' },
      )).status).toBe(200);
      expect(captured.at(-1)?.body.input).toEqual([
        productInstructions,
        { ...parentNewTaskToDiffChild, content: parentNewTaskToDiffChild.content.slice(0, 1) },
        newTask,
      ]);
    } finally {
      unregister(sessionId);
      clearSessionProvider(sessionId);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('strips cross-provider child agent_message encrypted_content on ChatGPT WebSocket parent frames and clears state on unregister', async () => {
    const wsReceived: Array<Record<string, unknown>> = [];
    const upstream = createServer(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_http_ok', output: [] }));
    });
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          wsReceived.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
          ws.send(JSON.stringify({ type: 'response.completed', response: { id: 'resp_ws_ok', output: [] } }));
        });
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    const wsOrigin = `http://127.0.0.1:${port}`;
    proxyUpstream.url = `${wsOrigin}?key=fixture-ws-query-marker`;

    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers.filter((p) => p.id !== 'openai'),
        makeOAuthProvider('openai', 'https://chatgpt.com/backend-api/codex') as never,
        makeByokProvider('byok-locked-child', 'https://llm-api.example.invalid/v1', [
          { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna' },
        ]) as never,
      ],
    });
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-locked-child' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('oauth-bearer');
    await ensureCodexProxyReady();

    const sessionId = 'session-ws-cross-provider';
    setSessionProvider(sessionId, 'openai');
    registerComposed(sessionId, 'ws-parent', 'PRODUCT_PROMPT', {
      subagentRoute: {
        providerId: 'byok-locked-child',
        catalogModel: 'byok-openai-codex/gpt-6-luna',
        reasoningEffort: null,
      },
    });

    const childNewTask = {
      type: 'agent_message',
      id: 'amsg_ws_task',
      author: '/root',
      recipient: '/root/locked_worker',
      content: [{ type: 'input_text', text: 'Analyze bundle size' }],
    };
    const childReply = {
      type: 'agent_message',
      id: 'amsg_ws_reply',
      author: '/root/locked_worker',
      recipient: '/root',
      content: [
        { type: 'input_text', text: 'Bundle report' },
        { type: 'encrypted_content', encrypted_content: 'gAAAA_BYOK_CHILD_SECRET' },
      ],
    };
    const parentReasoning = { type: 'reasoning', id: 'rs_ws_parent', summary: [], encrypted_content: 'gAAAA_WS_PARENT_REASONING' };
    const parentCompaction = { type: 'compaction', id: 'cmp_ws_parent', encrypted_content: 'gAAAA_WS_PARENT_COMPACTION' };

    let client: WebSocket | null = null;
    try {
      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [childNewTask] },
          {
            'thread-id': 'ws-locked-child',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'ws-parent',
          },
        )).status,
      ).toBe(200);

      client = new WebSocket(`${getCodexProxyEndpoint().replace(/^http/, 'ws')}/responses`, {
        headers: { 'thread-id': 'ws-parent' },
      });
      await once(client, 'open');
      const replyPromise = once(client, 'message');
      client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-6-luna',
        input: [parentCompaction, parentReasoning, childReply],
      }));
      await replyPromise;

      expect(wsReceived).toHaveLength(1);
      const wsStripLog = proxyLogger.info.mock.calls.map(([message]) => String(message)).find(
        message => message.startsWith('stripped cross-channel Codex agent_message encrypted content')
          && /transport\s+: websocket/.test(message),
      );
      expect(wsStripLog).toContain(`: ${wsOrigin}\n`);
      expect(JSON.stringify(proxyLogger.info.mock.calls)).not.toContain('fixture-ws-query-marker');
      expect(wsReceived[0]?.input).toEqual([
        parentCompaction,
        parentReasoning,
        {
          type: 'agent_message',
          id: 'amsg_ws_reply',
          author: '/root/locked_worker',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'Bundle report' }],
        },
      ]);
      client.terminate();
      client = null;

      unregister(sessionId);
      clearSessionProvider(sessionId);

      setSessionProvider('session-ws-fresh', 'openai');
      registerComposed('session-ws-fresh', 'ws-parent', 'PRODUCT_PROMPT');
      registerChildThread('ws-parent', 'ws-locked-child');
      client = new WebSocket(`${getCodexProxyEndpoint().replace(/^http/, 'ws')}/responses`, {
        headers: { 'thread-id': 'ws-parent' },
      });
      await once(client, 'open');
      const freshReplyPromise = once(client, 'message');
      client.send(JSON.stringify({
        type: 'response.create',
        model: 'gpt-6-luna',
        input: [parentCompaction, parentReasoning, childReply],
      }));
      await freshReplyPromise;

      expect(wsReceived).toHaveLength(2);
      expect(wsReceived[1]?.input).toEqual([parentCompaction, parentReasoning, childReply]);
    } finally {
      client?.terminate();
      unregister(sessionId);
      clearSessionProvider(sessionId);
      unregister('session-ws-fresh');
      clearSessionProvider('session-ws-fresh');
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('reactively strips amsg encrypted_content and retries on truncated item-unverifiable HTTP 400 without error code', async () => {
    const captured: CapturedRequest[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      const raw = JSON.stringify(body.input ?? []);
      if (raw.includes('gAAAA_RESUMED_CROSS_CHANNEL')) {
        res.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'The encrypted content for item amsg_01a2c5af-b534-75b0-92cd-f0c127908dad could not be verified.',
          },
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_recovered', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxyUpstream.url = `http://127.0.0.1:${port}`;

    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        makeByokProvider('byok-reactive', 'https://llm-api.example.invalid/v1', [
          { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna' },
        ]) as never,
      ],
    });
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-reactive' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('provider-oauth');
    await ensureCodexProxyReady();

    const sessionId = 'session-reactive-amsg';
    setSessionProvider(sessionId, 'byok-reactive');
    registerComposed(sessionId, 'resumed-parent', 'PRODUCT_PROMPT');

    const payload = {
      model: 'byok-openai-codex/gpt-6-luna',
      input: [
        {
          type: 'agent_message',
          id: 'amsg_01a2c5af-b534-75b0-92cd-f0c127908dad',
          author: '/root/app_size_analysis',
          recipient: '/root',
          content: [
            { type: 'input_text', text: 'Message Type: MESSAGE' },
            { type: 'encrypted_content', encrypted_content: 'gAAAA_RESUMED_CROSS_CHANNEL' },
          ],
        },
      ],
    };

    try {
      const first = await postResponses(payload, { 'thread-id': 'resumed-parent' });
      expect(first.status).toBe(200);
      expect(captured).toHaveLength(2);
      expect(JSON.stringify(captured[0]!.body.input)).toContain('gAAAA_RESUMED_CROSS_CHANNEL');
      expect(captured[1]!.body.input).toEqual([
        productInstructions,
        {
          type: 'agent_message',
          id: 'amsg_01a2c5af-b534-75b0-92cd-f0c127908dad',
          author: '/root/app_size_analysis',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'Message Type: MESSAGE' }],
        },
      ]);

      const second = await postResponses(payload, { 'thread-id': 'resumed-parent' });
      expect(second.status).toBe(200);
      expect(captured).toHaveLength(3);
      expect(JSON.stringify(captured[2]!.body.input)).not.toContain('gAAAA_RESUMED_CROSS_CHANNEL');
    } finally {
      unregister(sessionId);
      clearSessionProvider(sessionId);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('handles unusable candidates, unknown authors on mixed channels, mid-session parent model switch, and guardian isolation', async () => {
    const captured: CapturedRequest[] = [];
    const upstream = createServer(async (req, res) => {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      captured.push({ url: req.url ?? '', headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ id: 'resp_edge_ok', output: [] }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const port = (upstream.address() as AddressInfo).port;
    proxyUpstream.url = `http://127.0.0.1:${port}`;

    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: [
        ...BUNDLED_CATALOG.providers,
        {
          ...makeByokProvider('byok-edge', 'https://llm-api.example.invalid/v1', [
            { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna' },
            { id: 'byok-openai-codex/gpt-6.2-sol', name: 'GPT-6.2 Sol' },
            { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna' },
          ]),
          models: {
            codex: [
              { id: 'byok-openai-codex/gpt-6-luna', name: 'GPT-6 Luna', efforts: ['medium', 'high'], defaultEffort: 'medium' },
              { id: 'byok-openai-codex/gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['medium', 'high'], defaultEffort: 'medium' },
              { id: 'byok-openai-codex/gpt-6-disabled', name: 'Disabled', disabled: true, efforts: ['medium'], defaultEffort: 'medium' },
              { id: 'byok-openai-codex/gpt-6-unavailable', name: 'Unavailable interface', interfaceUnavailable: true, efforts: ['medium'], defaultEffort: 'medium' },
              { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', efforts: ['low', 'medium'], defaultEffort: 'medium' },
            ],
          },
        } as never,
      ],
    });
    setCustomProviderKeyReader((providerId) => (providerId === 'byok-edge' ? 'byok-secret' : null));
    setCodexProxyAuthInjection('provider-oauth');
    await ensureCodexProxyReady();

    const sessionId = 'session-edge-cases';
    setSessionProvider(sessionId, 'byok-edge');
    registerComposed(sessionId, 'edge-parent', 'PRODUCT_PROMPT');
    registerReviewerRouteContext(sessionId, 'edge-parent', 'byok-openai-codex/gpt-6-luna');

    try {
      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [] },
          { 'thread-id': 'edge-parent' },
        )).status,
      ).toBe(200);

      for (const model of ['gpt-6-disabled', 'gpt-6-unavailable']) {
        expect((await postResponses({ model, input: [] }, {
          'thread-id': `edge-child-${model}`,
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'edge-parent',
        })).status).toBe(200);
        expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6-luna');
      }

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'edge-child-unmapped',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'edge-parent',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('gpt-5.6-luna');

      const unmappedChildReply = {
        type: 'agent_message',
        id: 'amsg_unmapped_worker',
        author: '/root/unmapped_worker',
        recipient: '/root',
        content: [
          { type: 'input_text', text: 'Unmapped worker output' },
          { type: 'encrypted_content', encrypted_content: 'gAAAA_UNMAPPED_CHILD' },
        ],
      };
      const opaqueReply = {
        ...unmappedChildReply,
        id: 'amsg_unmapped_opaque',
        content: [{ type: 'encrypted_content', encrypted_content: 'gAAAA_UNMAPPED_OPAQUE' }],
      };
      const selfRootNote = {
        type: 'agent_message',
        id: 'amsg_self_root',
        author: '/root',
        recipient: '/root',
        content: [
          { type: 'input_text', text: 'Root note' },
          { type: 'encrypted_content', encrypted_content: 'gAAAA_SELF_ROOT' },
        ],
      };
      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [unmappedChildReply, opaqueReply, selfRootNote] },
          { 'thread-id': 'edge-parent' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.input).toEqual([productInstructions, unmappedChildReply, opaqueReply, selfRootNote]);

      const oldSameChannelChild = {
        type: 'agent_message',
        id: 'amsg_old_same_child',
        author: '/root/old_luna_worker',
        recipient: '/root',
        content: [
          { type: 'input_text', text: 'Luna worker output' },
          { type: 'encrypted_content', encrypted_content: 'gAAAA_OLD_LUNA_CHILD' },
        ],
      };
      expect(
        (await postResponses(
          {
            model: 'byok-openai-codex/gpt-6-luna',
            input: [{
              type: 'agent_message',
              author: '/root',
              recipient: '/root/old_luna_worker',
              content: [{ type: 'input_text', text: 'task' }],
            }],
          },
          {
            'thread-id': 'edge-child-luna',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'edge-parent',
          },
        )).status,
      ).toBe(200);

      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6-luna', input: [oldSameChannelChild] },
          { 'thread-id': 'edge-parent' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.input).toEqual([productInstructions, oldSameChannelChild]);

      expect(
        (await postResponses(
          { model: 'byok-openai-codex/gpt-6.2-sol', input: [oldSameChannelChild] },
          { 'thread-id': 'edge-parent' },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('openai-codex/gpt-6.2-sol');
      expect(captured.at(-1)?.body.input).toEqual([
        productInstructions,
        {
          type: 'agent_message',
          id: 'amsg_old_same_child',
          author: '/root/old_luna_worker',
          recipient: '/root',
          content: [{ type: 'input_text', text: 'Luna worker output' }],
        },
      ]);

      expect(
        (await postResponses(
          { model: 'gpt-5.6-luna', input: [] },
          {
            'thread-id': 'edge-guardian',
            'x-openai-subagent': 'guardian',
            'x-codex-parent-thread-id': 'edge-parent',
          },
        )).status,
      ).toBe(200);
      expect(captured.at(-1)?.body.model).toBe('gpt-5.6-luna');
    } finally {
      unregister(sessionId);
      clearSessionProvider(sessionId);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
