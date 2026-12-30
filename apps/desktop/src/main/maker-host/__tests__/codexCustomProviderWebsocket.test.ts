import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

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
  app: { isPackaged: false, getPath: vi.fn(() => '/tmp/cindy-codex-custom-ws-test'), getAppPath: vi.fn(() => process.cwd()) },
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../logger.js', () => {
  const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { createLogger: () => logger, getLogLevel: () => 'info', getLogDir: () => '/tmp/cindy-codex-custom-ws-test/logs' };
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

import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import type { RoutingDecision } from '@cindy/anthropic-compat-proxy';
import { createCodexProxyHost, type CodexProxyHostPorts } from '../codex-proxy-host';
import { withCopilotWebSocketHeaders } from '../copilot-account-url';
import { setActiveCatalog, setCustomProviders } from '../active-catalog';
import { setCustomProviderHeaderReader, setCustomProviderKeyReader } from '../provider-route';
import { clearAllSessionProviders, setSessionProvider } from '../session-provider-store';
import {
  deriveCodexCustomProviderRoutes,
  findCodexAppliedCustomProviderRoute,
  isCodexCustomProviderNamespacePath,
  parseCodexCustomProviderPath,
  relativeProviderRequestPath,
  setCodexAppliedCustomProviderRoutes,
} from '../codex-custom-provider-route';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  setCodexAppliedCustomProviderRoutes([]);
  setCustomProviders([]);
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviderKeyReader(() => null);
  setCustomProviderHeaderReader(() => null);
  clearAllSessionProviders();
});

function responseEvents(body: Record<string, unknown>, text: string) {
  const item = { type: 'message', role: 'assistant', id: 'msg_response', content: [{ type: 'output_text', text, annotations: [] }] };
  return [
    { type: 'rate_limits.updated', rate_limits: [] },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: {
      id: 'resp_response', object: 'response', status: 'completed', model: body.model, output: [item],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    } },
  ];
}

async function startWsUpstream(allowUpgrade = true, text = 'ws-ok', bindHost = '127.0.0.1') {
  const upgradeRequests: Array<{ url: string; headers: Record<string, string | string[] | undefined> }> = [];
  const httpRequests: Array<{ url: string; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }> = [];
  const messages: Array<Record<string, unknown>> = [];
  const connections = new Set<WebSocket>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
    httpRequests.push({ url: req.url ?? '', headers: { ...req.headers }, body });
    if (req.url?.endsWith('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-fixture',
        object: 'chat.completion',
        created: 1,
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'chat-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of responseEvents(body, text)) res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    upgradeRequests.push({ url: req.url ?? '', headers: { ...req.headers } });
    if (!allowUpgrade) {
      socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      connections.add(ws);
      ws.on('close', () => connections.delete(ws));
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        messages.push(parsed);
        for (const event of responseEvents(parsed, text)) ws.send(JSON.stringify(event));
      });
    });
  });
  server.listen(0, bindHost);
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const ws of connections) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://${bindHost}:${port}`, upgradeRequests, httpRequests, messages };
}

function createHost() {
  const host = createCodexProxyHost({
    bearerKeyFromHeaders: () => null,
    reportCindyGatewayKeyRejected: () => {},
    createAttachmentRecovery: () => () => null,
    createRequestSizeController: (_resolve: unknown, preprocessor: import('@cindy/anthropic-compat-proxy').InlineImagePreprocessor) => ({
      preprocessor,
      control: async () => null,
    }),
    restrictSubscriptionRequest: () => null,
    withSubscriptionFastRequestPolicy: (decision: RoutingDecision | null) => decision,
    peekGrokAccessToken: () => null,
    isClaudeSubscriptionProviderId: (id?: string | null) => id === 'anthropic',
    isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai',
    buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:1/v1',
    CODEX_OAUTH_UPSTREAM: 'http://127.0.0.1:1/oauth-decoy',
    claudeUpstreamEndpoint: () => 'http://127.0.0.1:1',
    isOpenAiSubscriptionProviderId: (id?: string | null) => id === 'openai',
    createXaiProxyAuthInvalidationObserver: () => () => null,
    resolveDesktopOutboundProxy: async () => null,
    outboundFetch: async (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
    readSilentEncryptedRetrySettings: () => ({ enabled: false }),
    recordXaiRateLimitSnapshot: () => {},
    CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-openai-actor-authorization',
    codexCustomProviderRoutesSignature: () => '',
    findCodexAppliedCustomProviderRoute,
    isCodexCustomProviderNamespacePath,
    parseCodexCustomProviderPath,
    relativeProviderRequestPath,
    setAppliedCustomProviderRoutes: setCodexAppliedCustomProviderRoutes,
  } as unknown as CodexProxyHostPorts);
  host.setCodexProxyAuthInjection('env-key');
  cleanups.push(() => host.disposeCodexProxy());
  return host;
}

function configureProvider(upstream: string, extra: { supportsWebSockets?: boolean; supportsImageGeneration?: boolean; models?: Array<Record<string, unknown>> } = {}) {
  const provider = buildUserProvider({
    id: 'ws-provider',
    name: 'WebSocket Provider',
    runtimes: {
      codex: {
        baseUrl: `${upstream}/v1`,
        wireProtocol: 'openai-responses',
        ...(extra.supportsWebSockets ? { supportsWebSockets: true } : {}),
        ...(extra.supportsImageGeneration ? { supportsImageGeneration: true } : {}),
        models: (extra.models ?? [{ id: 'chat-text', name: 'Chat Text' }]) as never,
      },
    },
  });
  setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] });
  setCustomProviders([provider]);
  setCustomProviderKeyReader(() => 'fixture-provider-key');
  setCustomProviderHeaderReader(() => ({ 'x-vendor-token': 'fixture-header' }));
  return provider;
}

async function openClient(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  const client = new WebSocket(url, { headers, perMessageDeflate: false });
  cleanups.push(() => client.terminate());
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
    client.once('unexpected-response', (_req, res) => reject(new Error(`HTTP_${res.statusCode}`)));
  });
  return client;
}

async function upgradeStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  const client = new WebSocket(url, { headers, perMessageDeflate: false });
  cleanups.push(() => client.terminate());
  return new Promise<number>((resolve, reject) => {
    client.once('open', () => {
      client.terminate();
      reject(new Error('Expected upgrade rejection but WebSocket opened'));
    });
    client.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    client.once('error', reject);
  });
}

async function sendAndReceive(client: WebSocket, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const completed = new Promise<Record<string, unknown>>((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (parsed.type !== 'response.completed') return;
      client.off('message', onMessage);
      client.off('error', reject);
      resolve(parsed);
    };
    client.on('message', onMessage);
    client.once('error', reject);
  });
  client.send(JSON.stringify(body));
  return completed;
}

describe('custom Provider Codex WebSocket transport', () => {
  it('tunnels the custom Provider route to its upstream path with Provider credentials for two rounds', async () => {
    const upstream = await startWsUpstream();
    configureProvider(upstream.url, { supportsWebSockets: true });
    const routes = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [{ id: 'chat-text', name: 'Chat Text' }],
        } },
      })] },
    );
    expect(routes).toHaveLength(1);
    setCodexAppliedCustomProviderRoutes(routes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint();
    const client = await openClient(
      `${endpoint.replace(/^http/, 'ws')}/_cindy/custom-provider/${routes[0]!.routeId}/responses?x=1`,
      {
        authorization: 'Bearer codex-placeholder',
        'chatgpt-account-id': 'account-secret',
        'openai-beta': 'responses-websocket-v1',
        'x-openai-actor-authorization': 'local-image-extension',
        'thread-id': 'custom-ws-thread',
      },
    );
    expect(upstream.upgradeRequests).toHaveLength(1);
    expect(upstream.upgradeRequests[0]!.url).toBe('/v1/responses?x=1');
    expect(upstream.upgradeRequests[0]!.headers.authorization).toBe('Bearer fixture-provider-key');
    expect(upstream.upgradeRequests[0]!.headers['x-vendor-token']).toBe('fixture-header');
    expect(upstream.upgradeRequests[0]!.headers['openai-beta']).toBe('responses-websocket-v1');
    expect(upstream.upgradeRequests[0]!.headers['chatgpt-account-id']).toBeUndefined();
    expect(upstream.upgradeRequests[0]!.headers['x-openai-actor-authorization']).toBeUndefined();
    expect(upstream.upgradeRequests[0]!.headers['x-api-key']).toBeUndefined();
    const first = await sendAndReceive(client, {
      type: 'response.create', model: 'chat-text', input: 'one', reasoning: { effort: 'high' },
    });
    expect(first).toMatchObject({ type: 'response.completed' });
    const second = await sendAndReceive(client, { type: 'response.create', model: 'chat-text', input: 'two' });
    expect(second).toMatchObject({ type: 'response.completed' });
    expect(upstream.upgradeRequests).toHaveLength(1);
    expect(upstream.messages).toHaveLength(2);
    expect(upstream.messages.map((message) => message.input)).toEqual(['one', 'two']);
    expect(upstream.messages[0]).not.toHaveProperty('reasoning');
  });

  it('routes same-provider Chat subagents through the Chat bridge after HTTP fallback', async () => {
    const upstream = await startWsUpstream();
    const provider = buildUserProvider({
      id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
        baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [
          { id: 'chat-text', name: 'Chat Text' },
          { id: 'child-chat', name: 'Child Chat', route: { baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-chat' } },
        ],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviders([provider]);
    setCustomProviderKeyReader(() => 'fixture-provider-key');
    setCustomProviderHeaderReader(() => ({ 'x-vendor-token': 'fixture-header' }));
    const routes = deriveCodexCustomProviderRoutes(catalog);
    setCodexAppliedCustomProviderRoutes(routes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    setSessionProvider('session-chat-subagent', 'ws-provider');
    host.registerComposed('session-chat-subagent', 'chat-subagent-parent', '', {
      subagentRoute: { providerId: 'ws-provider', catalogModel: 'child-chat', reasoningEffort: null },
    });
    const response = await fetch(
      `${host.getCodexProxyEndpoint()}/_cindy/custom-provider/${routes[0]!.routeId}/responses`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer codex-placeholder',
          'content-type': 'application/json',
          'thread-id': 'chat-subagent-child',
          'x-codex-parent-thread-id': 'chat-subagent-parent',
          'x-openai-subagent': 'collab_spawn',
        },
        body: JSON.stringify({ model: 'chat-text', input: 'hello', stream: true }),
      },
    );
    await response.text();
    expect(response.status).toBe(200);
    expect(upstream.httpRequests).toHaveLength(1);
    expect(upstream.httpRequests[0]!.url).toBe('/v1/chat/completions');
    expect(upstream.httpRequests[0]!.body.model).toBe('child-chat');
  });

  it('repairs foreign compaction history when a WebSocket-only route falls back to HTTP', async () => {
    const upstream = await startWsUpstream(true, 'ws-ok', '127.0.0.2');
    configureProvider(upstream.url, { supportsWebSockets: true });
    const routes = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [{ id: 'chat-text', name: 'Chat Text' }],
        } },
      })] },
    );
    setCodexAppliedCustomProviderRoutes(routes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const response = await fetch(
      `${host.getCodexProxyEndpoint()}/_cindy/custom-provider/${routes[0]!.routeId}/responses`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer codex-placeholder',
          'content-type': 'application/json',
          'thread-id': 'ws-compaction-http-fallback',
        },
        body: JSON.stringify({
          model: 'chat-text',
          stream: true,
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }] },
            { type: 'compaction', encrypted_content: 'opaque' },
          ],
        }),
      },
    );
    await response.text();
    expect(response.status).toBe(200);
    expect(upstream.httpRequests).toHaveLength(1);
    expect(upstream.httpRequests[0]!.url).toBe('/v1/responses');
    const httpInput = upstream.httpRequests[0]!.body.input as unknown[];
    expect(httpInput[0]).toEqual({
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }],
    });
    expect(httpInput[1]).toMatchObject({
      type: 'message', role: 'user',
      content: [{ type: 'input_text', text: expect.stringContaining('Earlier conversation history was compacted into an encrypted snapshot') }],
    });
  });

  it('applies configured subagent routing before validating custom provider frames', async () => {
    const upstream = await startWsUpstream();
    configureProvider(upstream.url, { supportsWebSockets: true });
    const routes = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [{ id: 'chat-text', name: 'Chat Text', reasoning: true, reasoningEfforts: ['low'] }],
        } },
      })] },
    );
    setCodexAppliedCustomProviderRoutes(routes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    setSessionProvider('session-subagent', 'ws-provider');
    host.registerComposed('session-subagent', 'subagent-parent', '', {
      subagentRoute: { providerId: 'ws-provider', catalogModel: 'chat-text', reasoningEffort: 'high' },
    });
    const client = await openClient(
      `${host.getCodexProxyEndpoint().replace(/^http/, 'ws')}/_cindy/custom-provider/${routes[0]!.routeId}/responses`,
      {
        authorization: 'Bearer codex-placeholder',
        'thread-id': 'subagent-child',
        'x-codex-parent-thread-id': 'subagent-parent',
        'x-openai-subagent': 'collab_spawn',
      },
    );
    const completed = await sendAndReceive(client, {
      type: 'response.create', model: 'unrouted-placeholder', input: 'subagent', reasoning: { effort: 'high' },
    });
    expect(completed).toMatchObject({ type: 'response.completed' });
    expect(upstream.messages).toHaveLength(1);
    expect(upstream.messages[0]!.model).toBe('chat-text');
    expect(upstream.messages[0]).toMatchObject({ reasoning: { effort: 'low' } });
    expect(host.getObservedCodexSubagentIdentity('subagent-child')).toEqual({
      model: 'chat-text', reasoningEffort: 'low',
    });
    const cancelled = await sendAndReceive(client, { type: 'response.cancel', response_id: 'resp_response' });
    expect(cancelled).toMatchObject({ type: 'response.completed' });
    expect(upstream.messages).toHaveLength(2);
    expect(upstream.messages[1]).toMatchObject({ type: 'response.cancel' });
    expect(upstream.messages[1]).not.toHaveProperty('model');
    expect(host.getObservedCodexSubagentIdentity('subagent-child')).toEqual({
      model: 'chat-text', reasoningEffort: 'low',
    });
  });

  it('adds Copilot SDK defaults to custom Provider WebSocket handshakes without overriding explicit headers', () => {
    const decision: RoutingDecision = {
      upstreamOverride: 'https://api.individual.githubcopilot.com',
      headerOverride: { authorization: 'Bearer copilot-token' },
    };
    const routing = { upstream: 'https://api.individual.githubcopilot.com', authStrategy: 'oauth-token' as const };
    const defaults = withCopilotWebSocketHeaders(decision, routing, '/responses', {
      authorization: 'Bearer codex-placeholder',
    });
    expect(defaults?.headerOverride?.['Copilot-Integration-Id']).toBe('vscode-chat');
    expect(defaults?.headerOverride?.['Editor-Version']).toEqual(expect.any(String));
    const explicit = withCopilotWebSocketHeaders(decision, routing, '/responses', {
      authorization: 'Bearer codex-placeholder',
      'editor-version': 'custom-editor',
    });
    expect(explicit?.headerOverride).not.toHaveProperty('Editor-Version');
  });

  it('repairs foreign compaction history in custom Provider WebSocket frames', async () => {
    const upstream = await startWsUpstream(true, 'ws-ok', '127.0.0.2');
    configureProvider(upstream.url, { supportsWebSockets: true });
    const routes = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [{ id: 'chat-text', name: 'Chat Text' }],
        } },
      })] },
    );
    setCodexAppliedCustomProviderRoutes(routes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint().replace(/^http/, 'ws');
    const client = await openClient(`${endpoint}/_cindy/custom-provider/${routes[0]!.routeId}/responses`, {
      authorization: 'Bearer codex-placeholder',
      'thread-id': 'ws-compaction-thread',
    });
    const completed = await sendAndReceive(client, {
      type: 'response.create',
      model: 'chat-text',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }] },
        { type: 'compaction', encrypted_content: 'opaque' },
      ],
    });
    expect(completed).toMatchObject({ type: 'response.completed' });
    expect(upstream.messages).toHaveLength(1);
    const frameInput = upstream.messages[0]!.input as unknown[];
    expect(frameInput[0]).toEqual({
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }],
    });
    expect(frameInput[1]).toMatchObject({
      type: 'message', role: 'user',
      content: [{ type: 'input_text', text: expect.stringContaining('Earlier conversation history was compacted into an encrypted snapshot') }],
    });
  });

  it('declines upgrades for Routes that are not WebSocket-enabled or have per-model endpoint ambiguity', async () => {
    const upstream = await startWsUpstream();
    configureProvider(upstream.url, { supportsImageGeneration: true });
    const imageRoutes = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsImageGeneration: true,
          models: [{ id: 'chat-text', name: 'Chat Text' }],
        } },
      })] },
    );
    setCodexAppliedCustomProviderRoutes(imageRoutes);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint().replace(/^http/, 'ws');
    expect(await upgradeStatus(
      `${endpoint}/_cindy/custom-provider/${imageRoutes[0]!.routeId}/responses`,
    )).toBe(426);
    expect(upstream.upgradeRequests).toHaveLength(0);

    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
      id: 'mixed-provider',
      name: 'Mixed Provider',
      runtimes: { codex: {
        baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [
          { id: 'model-a', name: 'Model A' },
          { id: 'model-b', name: 'Model B', route: { baseUrl: `${upstream.url}/alternate`, wireProtocol: 'openai-responses' } },
        ],
      } },
    })] });
    const mixedRoute = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'mixed-provider', name: 'Mixed Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [
            { id: 'model-a', name: 'Model A' },
            { id: 'model-b', name: 'Model B', route: { baseUrl: `${upstream.url}/alternate`, wireProtocol: 'openai-responses' } },
          ],
        } },
      })] })[0]!;
    setCodexAppliedCustomProviderRoutes([mixedRoute]);
    expect(await upgradeStatus(
      `${endpoint}/_cindy/custom-provider/${mixedRoute.routeId}/responses`,
    )).toBe(426);
    expect(upstream.upgradeRequests).toHaveLength(0);
  });

  it('propagates an upstream WebSocket refusal as 426 without using another upstream', async () => {
    const upstream = await startWsUpstream(false);
    configureProvider(upstream.url, { supportsWebSockets: true });
    const route = deriveCodexCustomProviderRoutes(
      { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, buildUserProvider({
        id: 'ws-provider', name: 'WebSocket Provider', runtimes: { codex: {
          baseUrl: `${upstream.url}/v1`, wireProtocol: 'openai-responses', supportsWebSockets: true,
          models: [{ id: 'chat-text', name: 'Chat Text' }],
        } },
      })] },
    )[0]!;
    setCodexAppliedCustomProviderRoutes([route]);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const endpoint = host.getCodexProxyEndpoint().replace(/^http/, 'ws');
    expect(await upgradeStatus(
      `${endpoint}/_cindy/custom-provider/${route.routeId}/responses`,
    )).toBe(426);
    expect(upstream.upgradeRequests).toHaveLength(1);
    expect(upstream.upgradeRequests[0]!.url).toBe('/v1/responses');
  });

  const nativeCodexBinary = process.env.CINDY_TEST_CODEX_BINARY;

  async function runNativeCodex(endpoint: string, routeId: string, modelProviderId: string, supportsWebSockets: boolean) {
    const home = await mkdtemp(join(tmpdir(), 'cindy-custom-ws-'));
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
    await writeFile(join(home, 'config.toml'), [
      'model="chat-text"',
      `model_provider="${modelProviderId}"`,
      'cli_auth_credentials_store="file"',
      'check_for_update_on_startup=false',
      'web_search="disabled"',
      '[analytics]',
      'enabled=false',
      `[model_providers.${modelProviderId}]`,
      'name="Cindy Custom Provider"',
      `base_url="${endpoint}/_cindy/custom-provider/${routeId}"`,
      'wire_api="responses"',
      'env_key="XDT_CODEX_API_KEY"',
      'requires_openai_auth=false',
      `supports_websockets=${supportsWebSockets}`,
      'request_max_retries=0',
      'stream_max_retries=0',
    ].join('\n'));
    const { SystemRoot, PATH, TEMP, TMP } = process.env;
    const run = promisify(execFile)(nativeCodexBinary!, [
      'exec', '--json', '--disable', 'shell_snapshot', '--disable', 'apps', '--disable', 'plugins',
      '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', 'Reply with the fixture text.',
    ], {
      cwd: home,
      timeout: 45_000,
      windowsHide: true,
      env: {
        SystemRoot, PATH, TEMP, TMP, CODEX_HOME: home, HOME: home, USERPROFILE: home,
        XDT_CODEX_API_KEY: 'placeholder', NO_PROXY: '127.0.0.1,localhost',
      },
    });
    run.child.stdin?.end();
    return run;
  }

  it.skipIf(!nativeCodexBinary)('native Codex completes a turn over the custom Provider WebSocket', async () => {
    const upstream = await startWsUpstream(true, 'ws-native-ok');
    const provider = configureProvider(upstream.url, { supportsWebSockets: true });
    const route = deriveCodexCustomProviderRoutes({
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, provider],
    })[0]!;
    setCodexAppliedCustomProviderRoutes([route]);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const result = await runNativeCodex(host.getCodexProxyEndpoint(), route.routeId, route.modelProviderId, true);
    expect(result.stdout).toContain('ws-native-ok');
    expect(upstream.upgradeRequests.length).toBeGreaterThan(0);
    expect(upstream.upgradeRequests.at(-1)!.url).toBe('/v1/responses');
    expect(upstream.upgradeRequests.at(-1)!.headers.authorization).toBe('Bearer fixture-provider-key');
    expect(upstream.messages.length).toBeGreaterThan(0);
  }, 60_000);

  it.skipIf(!nativeCodexBinary)('native Codex falls back to HTTP on the same custom Provider after a 426', async () => {
    const upstream = await startWsUpstream(false, 'http-native-ok');
    const provider = configureProvider(upstream.url, { supportsWebSockets: true });
    const route = deriveCodexCustomProviderRoutes({
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, provider],
    })[0]!;
    setCodexAppliedCustomProviderRoutes([route]);
    const host = createHost();
    await host.ensureCodexProxyReady();
    const result = await runNativeCodex(host.getCodexProxyEndpoint(), route.routeId, route.modelProviderId, true);
    expect(result.stdout).toContain('http-native-ok');
    expect(upstream.upgradeRequests.length).toBeGreaterThan(0);
    expect(upstream.httpRequests.length).toBeGreaterThan(0);
    expect(upstream.httpRequests[0]!.url).toBe('/v1/responses');
    expect(upstream.httpRequests[0]!.headers.authorization).toBe('Bearer fixture-provider-key');
  }, 60_000);
});
