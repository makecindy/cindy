import { createServer } from 'node:http';
import { buildUserProvider } from '@cindy/model-providers';
import { bindHostedAttachmentPreservation } from '../attachmentPreservation.js';
import { setCustomProviders } from '../active-catalog.js';
import { setCustomProviderKeyReader } from '../provider-route.js';
import sharp from 'sharp';
import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';
import { MODEL_REQUEST_SOURCE, MODEL_SUBAGENT_USAGE } from '@cindy/maker-core/tool-lifecycle';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl.js';
import { GhostTurnTranslator } from '../../cindy-brain/subscriptionGateway.js';
import { createRuntimeModelRequestProxyPolicy } from '../../maker-ipc/runtimeModelRequestCore.js';
import { once } from 'node:events';
import type { Transform } from 'node:stream';
import { createWebSocketMessageTransform } from '@cindy/anthropic-compat-proxy';
import type { RequestSizeController, RoutingTransform } from '@cindy/anthropic-compat-proxy';
import { createAttachmentRecoveryService } from '../oversizedAttachmentRecoveryCore.js';
import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../anthropicCompatProxyHostCore.js';
import { clearUsagePricing, registerUsagePricing } from '../model-usage-pricing.js';
import { setSessionProvider, clearSessionProvider } from '../session-provider-store.js';
import { describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => [] as Array<{ kind: string; options: Record<string, unknown> }>);
const current = vi.hoisted(() => ({ kind: '' }));
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>()),
  createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
    captured.push({ kind: current.kind, options });
    return { url: `http://127.0.0.1:${10_000 + captured.length}`, dispose: async () => {} };
  }),
}));

import { createCodexProxyHost, type CodexProxyHostPorts } from '../codex-proxy-host.js';

const ports = (): CodexProxyHostPorts => ({
  bearerKeyFromHeaders: () => null,
  reportCindyGatewayKeyRejected: () => {},
  createAttachmentRecovery: () => null,
  createRequestSizeController: (_resolve: unknown, preprocessor: import('@cindy/anthropic-compat-proxy').InlineImagePreprocessor): ReturnType<CodexProxyHostPorts['createRequestSizeController']> => ({ preprocessor, control: async () => null }),
  restrictSubscriptionRequest: (decision: unknown) => decision,
  withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
  peekGrokAccessToken: () => null,
  isClaudeSubscriptionProviderId: () => false,
  isXaiSubscriptionProviderId: (id?: string | null) => id === 'xai',
  buildCodexGatewayBaseUrl: () => 'http://127.0.0.1:2/v1',
  CODEX_OAUTH_UPSTREAM: 'http://127.0.0.1:3',
  claudeUpstreamEndpoint: () => 'http://127.0.0.1:2',
  isOpenAiSubscriptionProviderId: (id?: string | null) => id === 'openai',
  createXaiProxyAuthInvalidationObserver: () => undefined,
  resolveDesktopOutboundProxy: async () => null,
  outboundFetch: async () => new Response(null),
  readSilentEncryptedRetrySettings: () => ({ enabled: false }),
  recordXaiRateLimitSnapshot: () => {},
  CODEX_IMAGE_GENERATION_ACTOR_HEADER: 'x-cindy-image-generation-actor',
  codexCustomProviderRoutesSignature: () => '',
  findCodexAppliedCustomProviderRoute: () => null,
  isCodexCustomProviderNamespacePath: () => false,
  parseCodexCustomProviderPath: () => ({ kind: 'not-custom-provider-route' }),
  relativeProviderRequestPath: (url: string) => url,
  setAppliedCustomProviderRoutes: () => {},
} as unknown as CodexProxyHostPorts);

async function startEveryKind(host: ReturnType<typeof createCodexProxyHost>, tag: string) {
  const start = async (kind: string, run: () => Promise<void>) => { current.kind = `${tag}:${kind}`; await run(); };
  await start('main', () => host.ensureCodexProxyReady());
  for (const mode of ['oauth-bearer', 'env-key', 'provider-oauth'] as const)
    await start(`control-plane:${mode}`, () => host.ensureCodexControlPlaneProxyReady(mode));
  await start('custom-context', () => host.ensureCodexCustomContextProxyReady('scope-custom', 'env-key', []));
  await start('guest', () => host.ensureCodexCustomContextProxyReady('scope-guest', 'provider-oauth', [], 'xai', 'guest-session'));
  await host.disposeCodexProxy();
}

describe('the optional inbound check port of the Codex proxy core', () => {
  it('reaches every kind of proxy when given, is absent otherwise, and changes nothing else', async () => {
    await startEveryKind(createCodexProxyHost(ports()), 'without');
    const gate = () => null;
    await startEveryKind(createCodexProxyHost({ ...ports(), authorizeInbound: gate }), 'with');
    const kinds = ['main', 'control-plane:oauth-bearer', 'control-plane:env-key', 'control-plane:provider-oauth', 'custom-context', 'guest'];
    const byKind = (tag: string) => kinds.map(kind => captured.filter(entry => entry.kind === `${tag}:${kind}`));
    const without = byKind('without');
    const withGate = byKind('with');
    for (const [index, kind] of kinds.entries()) {
      expect(without[index], kind).toHaveLength(1);
      expect(withGate[index], kind).toHaveLength(1);
      const a = without[index]![0]!.options;
      expect(a.requestSizeController).toMatchObject({ preprocessor: { prepare: expect.any(Function), tighten: expect.any(Function) } });
      const b = withGate[index]![0]!.options;
      expect('authorizeInbound' in a, kind).toBe(false);
      expect(b.authorizeInbound, kind).toBe(gate);
      expect(Object.keys(b).filter(key => key !== 'authorizeInbound'), kind).toEqual(Object.keys(a));
    }
  });
});

it('proves the registered Codex root thread before allowing companion payload scope', async () => {
  const eligible: Array<() => boolean> = [];
  const policy: NonNullable<CodexProxyHostPorts['withRuntimeModelRequestPolicy']> = (decision, identity) => {
    expect(identity).toMatchObject({ agentKind: 'codex', sessionId: 'buddy-main' });
    eligible.push(identity.companionEligible!);
    return Promise.resolve(decision);
  };
  const host = createCodexProxyHost({ ...ports(), withRuntimeModelRequestPolicy: policy });
  current.kind = 'companion-payload-scope';
  host.registerComposed('buddy-main', 'root-thread', '');
  expect(host.registerChildThread('root-thread', 'child-thread')).toBe(true);
  try {
    await host.ensureCodexProxyReady();
    const route = captured.find(entry => entry.kind === current.kind)!.options.routingTransform as RoutingTransform;
    const send = (threadId: string) => route({ model: 'gpt-5', input: 'body' }, {
      reqId: 1, method: 'POST', url: '/v1/responses', headers: { 'thread-id': threadId },
    });
    await send('unregistered-thread');
    expect(eligible).toHaveLength(0);
    await send('root-thread');
    await send('child-thread');
    expect(eligible.map(check => check())).toEqual([true]);
    host.unregister('buddy-main');
    expect(eligible[0]!()).toBe(false);
  } finally {
    host.unregister('buddy-main');
    await host.disposeCodexProxy();
  }
});


it('keeps unverified children out of the request policy even when collab headers bind a route', async () => {
  const policy = vi.fn<NonNullable<CodexProxyHostPorts['withRuntimeModelRequestPolicy']>>(decision => decision);
  const host = createCodexProxyHost({ ...ports(), withRuntimeModelRequestPolicy: policy });
  current.kind = 'collab-payload-policy';
  host.registerComposed('collab-session', 'collab-root', '');
  try {
    await host.ensureCodexProxyReady();
    const route = captured.find(entry => entry.kind === current.kind)!.options.routingTransform as RoutingTransform;
    const send = (threadId: string, kind: string, parent: string) => route({ model: 'gpt-5', input: 'body' }, {
      reqId: 1, method: 'POST', url: '/v1/responses', headers: {
        'thread-id': threadId, 'x-openai-subagent': kind, 'x-codex-parent-thread-id': parent,
      },
    });
    await send('collab-child', 'collab_spawn', 'collab-root');
    await send('unknown-child', 'collab_spawn', 'unknown-root');
    await send('review-child', 'review', 'collab-root');
    await send('guardian-child', 'guardian', 'collab-root');
    expect(policy).not.toHaveBeenCalled();
  } finally {
    host.unregister('collab-session');
    await host.disposeCodexProxy();
  }
});

it.each(['collab_spawn', 'future-kind', 'guardian', ''])('checks MCP context and readback for a registered child with kind "%s"', async kind => {
  const identities: Array<Parameters<NonNullable<CodexProxyHostPorts['withRuntimeModelRequestPolicy']>>[1]> = [];
  let allowed = true;
  const host = createCodexProxyHost({ ...ports(),
    hasAttestedCodexDescendantMcpContext: (thread, root, session) => allowed && thread === 'verified-child' && root === 'verified-root' && session === 'verified-session',
    canCodexDescendantCallGhost: async () => allowed,
    canCodexDescendantReadback: async (_thread, _root, _session, instance, tool) => allowed && instance === 'folder' && tool === 'read_original',
    isCodexDescendantReadbackCurrent: (_thread, _root, _session, instance, tool) => allowed && instance === 'folder' && tool === 'read_original',
    withRuntimeModelRequestPolicy: (decision, identity) => { identities.push(identity); return decision; },
  });
  current.kind = `verified-child-policy-${kind}`;
  host.registerComposed('verified-session', 'verified-root', '');
  host.registerChildThread('verified-root', 'verified-child');
  try {
    await host.ensureCodexProxyReady();
    const route = captured.find(entry => entry.kind === current.kind)!.options.routingTransform as RoutingTransform;
    const send = (thread: string, tools: unknown[]) => route({ model: 'gpt-5', input: [], tools }, {
      reqId: 1, method: 'POST', url: '/v1/responses', headers: {
        'thread-id': thread, ...(kind ? { 'x-openai-subagent': kind } : {}), 'x-codex-parent-thread-id': 'verified-root',
      },
    });
    const tools = [{ type: 'function', name: 'mcp__cindy__ghost_call' }];
    await send('verified-child', tools);
    await send('verified-child', []);
    expect(identities).toHaveLength(2);
    for (const child of identities) {
      expect(child).toMatchObject({ sessionId: 'verified-session', independentTurnBudget: true });
      expect(child.companionEligible!()).toBe(false);
      expect(await child.isReadbackAvailable!('other-folder', 'read_original')).toBe(false);
      expect(await child.isReadbackAvailable!('folder', 'read_original')).toBe(true);
      expect(child.requestEligible!()).toBe(true);
    }
    await send('other-child', tools);
    allowed = false;
    expect(identities[0]!.requestEligible!()).toBe(false);
    await send('verified-child', tools);
    expect(identities).toHaveLength(2);
  } finally {
    host.unregister('verified-session');
    await host.disposeCodexProxy();
  }
});

it.each(['codex', 'claude-code'] as const)('passes the selected provider to image compression for %s without Pi headers', async engine => {
  const recovery = createAttachmentRecoveryService({
    getUserDataDir: () => { throw new Error('Provider-only test must not touch storage'); },
    media: {} as never,
  });
  const factoryPorts = { ...ports(), createRequestSizeController: recovery.createRequestSizeController };
  const codex = engine === 'codex' ? createCodexProxyHost(factoryPorts) : undefined;
  const claude = engine === 'claude-code' ? createAnthropicCompatProxyHost({
    ...factoryPorts,
    createPiWebSocketRequestPreparer: () => undefined,
    resolvePiWebSocketUpstream: () => undefined,
    piWebSocketTransforms: () => [],
    getPiNativeSubscriptionHandler: () => undefined,
    getResponsesBridgeHandler: () => undefined,
    subscriptionRequestAllowsFast: () => true,
  } as unknown as AnthropicCompatProxyHostPorts) : undefined;
  const sessionId = `image-provider-${engine}`;
  const threadId = `image-thread-${engine}`;
  current.kind = `image-provider:${engine}`;
  codex?.registerComposed(sessionId, threadId, '');
  claude?.setClaudeProxySessionIdResolver(id => id);
  try {
    if (codex) await codex.ensureCodexProxyReady();
    else await claude!.ensureAnthropicCompatProxyReady();
    const controller = captured.find(entry => entry.kind === current.kind)!.options.requestSizeController as RequestSizeController;
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#245681' } }).png({ compressionLevel: 0 }).toBuffer();
    const headers: Record<string, string> = codex ? { 'thread-id': threadId } : { 'x-claude-code-session-id': sessionId };
    for (const [providerId, modelId, expectedMime] of [
      ['openai', 'gpt-6-astra', 'image/webp'],
      ['xai', 'grok-4', 'image/png'],
      ['zhipu', 'glm-5', 'image/png'],
    ]) {
      setSessionProvider(sessionId, providerId);
      const route = controller.route!({ reqId: 1, method: 'POST', url: codex ? '/v1/responses' : '/v1/messages', headers }, { model: modelId });
      expect(route.providerId).toBe(providerId);
      const image = await controller.preprocessor!.prepare({ bytes: png, mimeType: 'image/png', route, signal: new AbortController().signal });
      expect(image?.mimeType).toBe(expectedMime);
      expect(image).toMatchObject({ width: 64, height: 48, changed: true });
      expect(await sharp(image!.bytes).raw().toBuffer()).toEqual(await sharp(png).raw().toBuffer());
    }
  } finally {
    clearSessionProvider(sessionId);
    codex?.unregister(sessionId);
    await codex?.disposeCodexProxy();
    await claude?.disposeAnthropicCompatProxy();
  }
});

it.each(['codex', 'claude-code'] as const)('enforces a model image budget and recovers on the %s Vertex bridge', async engine => {
  const { createAnthropicCompatProxy } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  const counts: number[] = [];
  const gateway = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    counts.push(body.match(/"inlineData"/g)?.length ?? 0);
    if (counts.length === 1) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '请求中的图片数量超过上限（最多 1 张，当前 2 张）' } }));
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Success' }] }, finishReason: 'STOP' }] }) + '\n\n');
    }
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const address = gateway.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
  const sessionId = 'vertex-' + engine;
  const model = 'gemini-3-flash-preview';
  const provider = buildUserProvider({ id: 'vertex-fixture', name: 'Fixture', runtimes: {
    [engine]: { baseUrl, wireProtocol: 'google-generative-ai', requestImageLimit: { maxImages: 50, safetyMargin: 0 },
      models: [{ id: model, name: model, api: 'google-vertex', supportsImageInput: true,
        requestImageLimit: { maxImages: 6, safetyMargin: 1 } }] },
  } });
  const recovery = createAttachmentRecoveryService({
    getUserDataDir: () => { throw new Error('Unbound session'); }, media: {} as never,
  });
  const factory = { ...ports(), createRequestSizeController: recovery.createRequestSizeController, outboundFetch: globalThis.fetch };
  const codex = engine === 'codex' ? createCodexProxyHost(factory) : undefined;
  const claude = engine === 'claude-code' ? createAnthropicCompatProxyHost({
    ...factory, createPiWebSocketRequestPreparer: () => undefined, resolvePiWebSocketUpstream: () => undefined,
    piWebSocketTransforms: () => [], getPiNativeSubscriptionHandler: () => undefined,
    getResponsesBridgeHandler: () => undefined, subscriptionRequestAllowsFast: () => true,
  } as unknown as AnthropicCompatProxyHostPorts) : undefined;
  const saved: Buffer[] = [];
  const release = bindHostedAttachmentPreservation(sessionId, async (_signal, run) =>
    run(async bytes => '/fixture/' + saved.push(bytes) + '.png'));
  setCustomProviders([provider]);
  setCustomProviderKeyReader(() => 'fixture-key');
  current.kind = sessionId;
  codex?.registerComposed(sessionId, sessionId, '');
  codex?.setCodexProxyAuthInjection('env-key');
  claude?.setClaudeProxySessionIdResolver(id => id);
  setSessionProvider(sessionId, provider.id);
  let proxy: Awaited<ReturnType<typeof createAnthropicCompatProxy>> | undefined;
  try {
    if (codex) await codex.ensureCodexProxyReady();
    else await claude!.ensureAnthropicCompatProxyReady();
    const options = captured.find(entry => entry.kind === sessionId)!.options;
    const headers: Record<string, string> = codex ? { 'thread-id': sessionId } : { 'x-claude-code-session-id': sessionId };
    const url = codex ? '/v1/responses' : '/v1/messages';
    proxy = await createAnthropicCompatProxy({ upstream: baseUrl, transformRequest: [],
      routingTransform: options.routingTransform as RoutingTransform, requestSizeController: options.requestSizeController as RequestSizeController });
    const content = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: { r: i, g: 23, b: 45 } } }).png().toBuffer();
      const data = png.toString('base64');
      return codex ? { type: 'input_image', image_url: 'data:image/png;base64,' + data }
        : { type: 'image', source: { type: 'base64', media_type: 'image/png', data } };
    }));
    const response = await fetch(proxy.url + url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: true, max_tokens: 512, [codex ? 'input' : 'messages']: [{ role: 'user', content }] }) });
    const text = await response.text();
    expect(counts, text.slice(-350)).toEqual([2, 1]);
    expect(text).toContain('Success');
    expect(saved).toHaveLength(5);
  } finally {
    release();
    await proxy?.dispose();
    clearSessionProvider(sessionId);
    setCustomProviders([]);
    setCustomProviderKeyReader(() => null);
    codex?.unregister(sessionId);
    await codex?.disposeCodexProxy();
    await claude?.disposeAnthropicCompatProxy();
    gateway.closeAllConnections();
    await new Promise<void>(resolve => gateway.close(() => resolve()));
  }
});

it('applies the child readback gate to full and incremental collaboration WebSocket frames', async () => {
  let attested = true;
  let readable = true;
  const probe = vi.fn(async () => readable);
  const transform = vi.fn<NonNullable<CodexProxyHostPorts['transformWebSocketModelRequest']>>(async (request, parsed, identity) => {
    expect(identity).toMatchObject({ sessionId: 'collab-ws-session', independentTurnBudget: true });
    expect(identity.companionEligible!()).toBe(false);
    if (!await identity.isReadbackAvailable!('folder', 'read_original')) return request;
    const body = parsed as { input: Array<{ output: string }> };
    return Buffer.from(JSON.stringify({ ...body, input: [{ ...body.input[0], output: 'folded' }] }));
  });
  const host = createCodexProxyHost({ ...ports(),
    hasAttestedCodexDescendantMcpContext: (thread, root, session) =>
      attested && thread === 'collab-ws-child' && root === 'collab-ws-root' && session === 'collab-ws-session',
    canCodexDescendantCallGhost: async () => true,
    canCodexDescendantReadback: probe,
    isCodexDescendantReadbackCurrent: () => readable,
    transformWebSocketModelRequest: transform,
  });
  current.kind = 'collab-websocket-readback';
  host.registerComposed('collab-ws-session', 'collab-ws-root', '');
  expect(host.registerChildThread('collab-ws-root', 'collab-ws-child')).toBe(true);
  setSessionProvider('collab-ws-session', 'openai');
  try {
    await host.ensureCodexProxyReady();
    const options = captured.find(entry => entry.kind === current.kind)!.options as unknown as {
      webSocketTransforms: (context: { url: string; headers: Record<string, string> }) => { outbound: Transform };
    };
    const send = async (incremental: boolean) => {
      const original = 'original-'.repeat(20);
      const body = {
        type: 'response.create', model: 'gpt-5.5',
        ...(incremental ? { previous_response_id: 'previous-response' } : {}),
        input: [{ type: 'function_call_output', call_id: 'call-1', output: original }],
      };
      const payload = Buffer.from(JSON.stringify(body));
      const header = Buffer.alloc(8);
      header[0] = 129; header[1] = 128 | 126; header.writeUInt16BE(payload.length, 2);
      const { outbound } = options.webSocketTransforms({ url: '/v1/responses', headers: {
        'thread-id': 'collab-ws-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'collab-ws-root',
      } });
      const forwarded: Buffer[] = [];
      outbound.on('data', chunk => forwarded.push(Buffer.from(chunk)));
      const ended = once(outbound, 'end');
      outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      return { original, body: JSON.parse(message.toString()) };
    };
    for (const incremental of [false, true]) {
      const result = await send(incremental);
      expect(result.body.input[0].output).toBe('folded');
      expect(result.body.previous_response_id).toBe(incremental ? 'previous-response' : undefined);
    }
    expect(transform).toHaveBeenCalledTimes(2);
    expect(probe).toHaveBeenCalledWith('collab-ws-child', 'collab-ws-root', 'collab-ws-session', 'folder', 'read_original');
    readable = false;
    const denied = await send(true);
    expect(denied.body.input[0].output).toBe(denied.original);
    attested = false;
    const unattested = await send(false);
    expect(unattested.body.input[0].output).toBe(unattested.original);
    expect(transform).toHaveBeenCalledTimes(3);
  } finally {
    clearSessionProvider('collab-ws-session');
    host.unregister('collab-ws-session');
    await host.disposeCodexProxy();
  }
});
it.each(['Claude JSON', 'Claude SSE', 'Codex HTTP', 'Codex WebSocket'].flatMap(route =>
  [false, true].map(child => ({ route, child }))))(
  'links $route payload to one normalized usage row through the proxy (registered child $child)',
  async ({ route, child }) => {
    const claude = route.startsWith('Claude');
    const agent = claude ? 'claude-code' : 'codex';
    const sessionId = 'usage-' + route + (child ? '-child' : '');
    const threadId = child ? 'registered-thread' : 'root';
    const turnId = 'turn';
    const requestId = 'upstream';
    const readSettings = () => ({ 'will-model-request': [{ pluginId: 'usage', onFailure: 'allow' as const }] });
    const seen: Array<{ requestId: string; requestStartedAt: number }> = [];
    const childCurrent = (thread: string, root: string, session: string) =>
      child && thread === threadId && root === 'root' && session === sessionId;
    const readbackCurrent = (thread: string, root: string, session: string, instance: string, tool: string) =>
      childCurrent(thread, root, session) && instance === 'usage' && tool === 'read_original';
    const readbackProbe = vi.fn(async (thread: string, root: string, session: string, instance: string, tool: string) =>
      readbackCurrent(thread, root, session, instance, tool));
    const control = createRuntimePluginControl({
      readSettings, captureOwner: () => () => true,
      screen: async (_, data) => {
        if ('requestId' in data && data.requestId && data.requestStartedAt) {
          seen.push({ requestId: data.requestId, requestStartedAt: data.requestStartedAt });
        }
        if (!claude && child && 'request' in data && data.request) {
          return {
            action: 'transform', ghostId: 'usage', ghostName: 'Usage', readbackTool: 'read_original',
            request: { ...data.request, input: [{ type: 'function_call_output', call_id: 'usage-call', output: 'folded' }] },
          };
        }
        return { action: 'allow' };
      },
    });
    const policy = createRuntimeModelRequestProxyPolicy({ diagnose: vi.fn(), readSettings, control: () => control });
    const common = { ...ports(), withRuntimeModelRequestPolicy: policy.withScopedRuntimeModelRequestPolicy };
    const codex = claude ? undefined : createCodexProxyHost({
      ...common,
      hasAttestedCodexDescendantMcpContext: childCurrent,
      canCodexDescendantCallGhost: async (thread, root, session) => childCurrent(thread, root, session),
      canCodexDescendantReadback: readbackProbe,
      isCodexDescendantReadbackCurrent: readbackCurrent,
      transformWebSocketModelRequest: policy.transformWebSocketModelRequest,
    });
    const cc = claude ? createAnthropicCompatProxyHost({
      ...common, createPiWebSocketRequestPreparer: () => undefined, resolvePiWebSocketUpstream: () => undefined,
      piWebSocketTransforms: () => [], getPiNativeSubscriptionHandler: () => undefined,
      getResponsesBridgeHandler: () => undefined, subscriptionRequestAllowsFast: () => true,
    } as unknown as AnthropicCompatProxyHostPorts) : undefined;
    current.kind = sessionId;
    codex?.registerComposed(sessionId, 'root', '');
    if (child && codex) expect(codex.registerChildThread('root', threadId)).toBe(true);
    codex?.setCodexProxyAuthInjection('oauth-bearer');
    cc?.setClaudeProxySessionIdResolver(id => id === 'sdk' ? sessionId : null);
    setSessionProvider(sessionId, claude ? 'anthropic' : 'openai');
    const end = vi.fn();
    const separate = vi.fn();
    const translator = new GhostTurnTranslator({
      sessionId, agent, now: Date.now, sink: { turnStart: vi.fn(), turnEnd: end, subagentUsage: separate },
    });
    translator.handleEvent({ type: 'status', source: agent, data: { isRunning: true } });
    try {
      if (codex) await codex.ensureCodexProxyReady();
      else await cc!.ensureAnthropicCompatProxyReady();
      const options = captured.find(entry => entry.kind === sessionId)!.options;
      const headers: Record<string, string> = claude ? { 'x-claude-code-session-id': 'sdk' } : {
        'thread-id': threadId,
        ...(child && (route !== 'Codex WebSocket' || process.env.CINDY_EXPECT_COLLAB_WEBSOCKET === '1')
          ? { 'x-openai-subagent': 'collab_spawn' } : {}),
        'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId, turn_id: route === 'Codex WebSocket' ? 'earlier' : turnId, request_kind: 'turn' }),
      };
      const ctx = { reqId: 1, headers, method: 'POST', url: claude ? '/v1/messages' : '/v1/responses' };
      const request = claude ? { model: 'claude-sonnet', messages: [{ role: 'user', content: 'text' }] }
        : { ...(route === 'Codex WebSocket' && {
          type: 'response.create',
          client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId, turn_id: turnId, request_kind: 'turn' }) },
        }), model: 'gpt-5', input: child ? [{ type: 'function_call_output', call_id: 'usage-call', output: 'original' }] : [], previous_response_id: 'prior' };
      const expectedRequest = !claude && child
        ? { ...request, input: [{ type: 'function_call_output', call_id: 'usage-call', output: 'folded' }] }
        : request;
      const message = { type: 'message', id: requestId, usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10 } };
      const completed = { type: 'response.completed', response: {
        id: requestId, usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 10 }, output_tokens: 5 },
      } };
      if (route === 'Codex WebSocket') {
        const upgrade = options.resolveWebSocketUpstream as (ctx: unknown) => string | null;
        expect(upgrade(ctx)).toBe(ports().CODEX_OAUTH_UPSTREAM);
        const open = options.webSocketTransforms as (ctx: unknown) => { outbound: Transform; inbound: Transform };
        const { outbound, inbound } = open(ctx);
        const read = new Promise<string>(resolve => {
          const reader = createWebSocketMessageTransform(true, frame => { resolve(frame.toString()); return frame; });
          reader.resume();
          outbound.pipe(reader);
        });
        const send = async (stream: Transform, value: unknown, masked: boolean) => {
          const body = Buffer.from(JSON.stringify(value));
          const prefix = Buffer.alloc(masked ? 8 : 4);
          prefix[0] = 129;
          prefix[1] = masked ? 254 : 126;
          prefix.writeUInt16BE(body.length, 2);
          const sent = once(stream, 'data');
          stream.write(Buffer.concat([prefix, body]));
          await sent;
        };
        await send(outbound, request, true);
        expect(JSON.parse(await read)).toEqual(expectedRequest);
        await send(inbound, { type: 'response.created', response: { id: requestId } }, false);
        await send(inbound, completed, false);
        outbound.end();
        inbound.end();
      } else {
        const decision = await (options.routingTransform as RoutingTransform)(request, ctx);
        const body = Buffer.from(JSON.stringify(request));
        expect(decision).toHaveProperty('transformRequestBody');
        const forwarded = await decision?.transformRequestBody?.(body, ctx);
        expect(JSON.parse(forwarded!.body.toString())).toEqual(expectedRequest);
        const json = route === 'Claude JSON';
        const sink = (options.responseObserver as ResponseObserver)({
          ...ctx, status: 200, requestHeaders: headers, requestBody: forwarded!.body, upstreamBase: 'https://example.invalid',
          responseHeaders: { 'content-type': json ? 'application/json' : 'text/event-stream' },
        });
        const bytes = json ? JSON.stringify(message)
          : 'data: ' + JSON.stringify(claude ? { type: 'message_start', message } : completed) + '\n\n';
        sink?.onData?.(Buffer.from(bytes.slice(0, 13)));
        sink?.onData?.(Buffer.from(bytes.slice(13)));
        sink?.onEnd?.();
      }
      expect(seen).toHaveLength(1);
      if (!claude && child) expect(readbackProbe).toHaveBeenCalledWith(threadId, 'root', sessionId, 'usage', 'read_original');
      const source = claude ? { agent, messageId: requestId } : { agent, threadId, turnId };
      const counts = { inputTokens: 20, outputTokens: 5, cacheReadTokens: 10 };
      const rows = [{
        ...counts, [MODEL_REQUEST_SOURCE]: source,
        ...(child ? { id: 'usage-private', [MODEL_SUBAGENT_USAGE]: { childId: threadId, includedInTurnTotal: claude } } : {}),
      }];
      const independent = child && !claude;
      if (independent) {
        translator.handleEvent({ type: 'account_usage', source: agent, data: {
          type: 'codex/usage_receipt', isSubagent: true, usage: { segments: rows },
        } });
        expect(separate).not.toHaveBeenCalled();
      }
      translator.handleEvent({ type: 'done', source: agent, data: claude
        ? { usage: message.usage, usageSegments: rows } : { usage: independent ? { inputTokens: 1 } : { ...counts, segments: rows } } });
      expect(end).toHaveBeenCalledTimes(1);
      expect(separate).toHaveBeenCalledTimes(independent ? 1 : 0);
      const usage = independent ? separate.mock.calls[0]![0] : end.mock.calls[0]![0].usage;
      if (independent) expect(end.mock.calls[0]![0].usage).toEqual({ inputTokens: 1 });
      else expect(usage).toMatchObject(counts);
      expect(usage.requests).toEqual([{
        ...counts, ...seen[0], agentRole: child ? 'subagent' : 'main', includedInTurnTotal: !independent,
        ...(child ? { usageId: expect.any(String), subagentId: expect.any(String) } : {}),
      }]);
      expect(JSON.stringify(usage)).not.toMatch(/upstream|usage-private|registered-thread/);
    } finally {
      translator.dispose();
      clearSessionProvider(sessionId);
      codex?.unregister(sessionId);
      await codex?.disposeCodexProxy();
      await cc?.disposeAnthropicCompatProxy();
    }
  },
);

it.each([false, true])('limits only images in the current WebSocket frame (incremental=%s)', async incremental => {
  const recovery = createAttachmentRecoveryService({
    getUserDataDir: () => { throw new Error('Unbound session'); }, media: {} as never,
  });
  const host = createCodexProxyHost({ ...ports(), createRequestSizeController: recovery.createRequestSizeController });
  const id = 'frame-limit-' + incremental;
  const release = bindHostedAttachmentPreservation(id, async (_signal, run) =>
    run(async (_bytes, _mime, index) => '/fixture/' + index + '.png'));
  current.kind = id;
  host.registerComposed(id, id, '');
  setCustomProviders([buildUserProvider({ id, name: id, runtimes: { codex: {
    baseUrl: 'https://fixture.invalid/v1', wireProtocol: 'openai-responses',
    models: [{ id: 'fixture', name: 'Fixture' }], requestImageLimit: { maxImages: 3, safetyMargin: 1 },
  } } })]);
  setSessionProvider(id, id);
  try {
    await host.ensureCodexProxyReady();
    const options = captured.find(entry => entry.kind === id)!.options as unknown as {
      webSocketTransforms: (context: { url: string; headers: Record<string, string> }) => { outbound: Transform };
    };
    const { outbound } = options.webSocketTransforms({ url: '/backend-api/codex/responses', headers: { 'thread-id': id } });
    const input = await Promise.all([1, 2, 3].map(async r => {
      const data = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r, g: 80, b: 10 } } }).png().toBuffer();
      return { type: 'input_image', image_url: 'data:image/png;base64,' + data.toString('base64') };
    }));
    const previous = incremental ? 'resp-existing' : undefined;
    const payload = Buffer.from(JSON.stringify({ type: 'response.create', model: 'fixture', previous_response_id: previous,
      input: [{ role: 'user', content: input }] }));
    const header = Buffer.alloc(8);
    header[0] = 129;
    header[1] = 128 | 126;
    header.writeUInt16BE(payload.length, 2);
    const frames: Buffer[] = [];
    const reader = createWebSocketMessageTransform(true, decoded => { frames.push(decoded); return decoded; });
    reader.resume();
    const done = once(reader, 'end');
    outbound.pipe(reader);
    outbound.end(Buffer.concat([header, payload]));
    await done;
    expect(frames).toHaveLength(1);
    const body = JSON.parse(frames[0].toString());
    expect(body.previous_response_id).toBe(previous);
    expect(body.input[0].content.map((block: { type: string }) => block.type)).toEqual(['input_text', 'input_text', 'input_image']);
  } finally {
    release();
    setCustomProviders([]);
    clearSessionProvider(id);
    host.unregister(id);
    await host.disposeCodexProxy();
  }
});

it('compresses PNGs in an incremental Codex WebSocket frame without removing images', async () => {
  const recovery = createAttachmentRecoveryService({
    getUserDataDir: () => { throw new Error('Incremental frames must not use storage'); },
    media: {} as never,
  });
  const controllers: RequestSizeController[] = [];
  const host = createCodexProxyHost({ ...ports(),
    createRequestSizeController: (...args) => {
      const controller = recovery.createRequestSizeController(...args);
      vi.spyOn(controller, 'control');
      controllers.push(controller);
      return controller;
    },
  });
  current.kind = 'image-websocket-incremental';
  host.registerComposed('image-ws-session', 'image-ws-thread', '');
  setSessionProvider('image-ws-session', 'openai');
  try {
    await host.ensureCodexProxyReady();
    const options = captured.find(entry => entry.kind === current.kind)!.options as unknown as {
      webSocketTransforms: (context: { url: string; headers: Record<string, string> }) => { outbound: Transform };
    };
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#456789' } }).png({ compressionLevel: 0 }).toBuffer();
    const image = { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` };
    const payload = Buffer.from(JSON.stringify({ type: 'response.create', model: 'gpt-6-astra', previous_response_id: 'prior-response', input: Array(52).fill(image) }));
    const header = Buffer.alloc(14);
    header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
    const { outbound } = options.webSocketTransforms({ url: '/backend-api/codex/responses', headers: { 'thread-id': 'image-ws-thread' } });
    const forwarded: Buffer[] = [];
    outbound.on('data', chunk => forwarded.push(Buffer.from(chunk)));
    const ended = once(outbound, 'end');
    outbound.end(Buffer.concat([header, payload]));
    await ended;
    let message: Buffer = Buffer.alloc(0);
    const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
    reader.resume();
    const read = once(reader, 'end');
    reader.end(Buffer.concat(forwarded));
    await read;
    expect(controllers[0].control).toHaveBeenCalledWith(expect.any(Buffer), 'responses', expect.objectContaining({ allowRemoval: false }));
    const body = JSON.parse(message.toString());
    expect(body.previous_response_id).toBe('prior-response');
    expect(body.input).toHaveLength(52);
    for (const item of body.input) expect(item.image_url).toMatch(/^data:image\/webp;base64,/);
    expect(await sharp(Buffer.from(body.input[0].image_url.split(',')[1], 'base64')).raw().toBuffer()).toEqual(await sharp(png).raw().toBuffer());
    expect(message.length).toBeLessThan(payload.length * 0.85);
  } finally {
    clearSessionProvider('image-ws-session');
    host.unregister('image-ws-session');
    await host.disposeCodexProxy();
  }
});

it('refreshes Codex proxy dispatch timestamp on revalidateBeforeDispatch recovery retries', async () => {
  vi.useFakeTimers();
  const firstAttemptMs = Date.parse('2026-12-21T11:59:58+08:00');
  const retryAttemptMs = Date.parse('2026-12-21T12:00:05+08:00');
  vi.setSystemTime(firstAttemptMs);
  const host = createCodexProxyHost(ports());
  const sessionId = 'codex-retry-ts-session';
  const threadId = 'codex-retry-ts-thread';
  const resolvePricing = registerUsagePricing(sessionId, true);
  host.registerComposed(sessionId, threadId, '');
  current.kind = 'codex-retry-ts';
  try {
    await host.ensureCodexProxyReady();
    const options = captured.findLast(entry => entry.kind === current.kind)!.options as unknown as {
      routingTransform: RoutingTransform;
      revalidateBeforeDispatch: (decision: unknown, ctx: { reqId: number; method: string; url: string; headers: Record<string, string> }) => unknown;
      responseObserver: ResponseObserver;
    };
    const headers = { 'thread-id': threadId };
    const reqCtx = { reqId: 71, method: 'POST', url: '/v1/chat/completions', headers };
    const body = { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] };
    const decision = await options.routingTransform(body, reqCtx);
    expect(options.revalidateBeforeDispatch(decision, reqCtx)).toBeNull();
    vi.setSystemTime(retryAttemptMs);
    expect(options.revalidateBeforeDispatch(decision, reqCtx)).toBeNull();
    const sink = options.responseObserver({
      reqId: 71,
      method: 'POST',
      url: '/v1/chat/completions',
      upstreamBase: 'https://api.deepseek.com',
      status: 200,
      requestHeaders: headers,
      responseHeaders: { 'content-type': 'application/json' },
      requestBody: Buffer.from(JSON.stringify(body)),
    });
    sink?.onData?.(Buffer.from(JSON.stringify({
      id: 'chatcmpl-retry-ok',
      model: 'deepseek-chat',
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    })));
    sink?.onEnd?.();
    expect(resolvePricing({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      threadId,
    })).toMatchObject({
      model: 'deepseek-chat',
      requestedAt: retryAttemptMs,
    });
  } finally {
    clearUsagePricing(sessionId);
    host.unregister(sessionId);
    await host.disposeCodexProxy();
    vi.useRealTimers();
  }
});
