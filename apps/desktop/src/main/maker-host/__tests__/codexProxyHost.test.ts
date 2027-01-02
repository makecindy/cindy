import fs from 'node:fs';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import { gzipSync, brotliCompressSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import type { RequestTransform } from '@cindy/anthropic-compat-proxy';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createResponsesChatHandler, translateResponsesRequest } from '@cindy/responses-chat-bridge';
import { createResponsesAnthropicHandler } from '@cindy/responses-anthropic-bridge';

vi.mock('../../mcp-integrations/codexEnvironment.desktop.js', () => ({ hasAttestedCodexDescendantMcpContext: () => false, canCodexDescendantCallGhost: async () => false, getAttestedCodexDescendantWorkingDir: () => undefined }));
vi.mock('../../mcp-integrations/ghost.desktop.js', () => ({ isAgentPluginToolAvailableByInstance: () => false }));
vi.mock('../../maker-ipc/botAuthorizationHost.js', () => ({ isBotAuthorizationSession: async () => false }));
import { createPiProviderFetch, handlePiProviderRequest } from '../pi-provider-transport.js';
import { TEST_XD_GATEWAY_BASE_URL as XD_GATEWAY_BASE_URL } from '../../../test/vitest/clientEndpointsFixture';

type Registry = {
  set(threadId: string, text: string): void;
  get(threadId: string): string | undefined;
  delete(threadId: string): void;
  readonly size: number;
};

const mockState = vi.hoisted(() => {
  let capturedRegistry: Registry | null = null;
  const state = {
    gatewayBaseUrl: '',
    reportCindyGatewayKeyRejected: vi.fn(),
    logLevel: 'debug' as 'info' | 'debug',
    userData: '/tmp/xdt-maker-test',
    logDir: '/tmp/xdt-maker-test/logs',
    logger: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    createAnthropicCompatProxy: vi.fn(),
    realStripTransforms: false,
    requestSizeControllerFactory: undefined as typeof import('../oversized-attachment-recovery.js').createRequestSizeController | undefined,
    createPiProviderFetch: vi.fn(() => vi.fn()),
    handlePiProviderRequest: vi.fn(async () => undefined),
    createResponsesChatHandler: vi.fn(() => ({ handle: vi.fn(async () => undefined) })),
    createResponsesAnthropicHandler: vi.fn(() => ({ handle: vi.fn(async () => undefined) })),
    injectionTransform: vi.fn<(body: unknown, ctx: unknown) => unknown | null>(() => null),
    stripNonAnthropicFields: vi.fn<(body: unknown, ctx: unknown) => unknown | null>(() => null),
    recordXaiRateLimitSnapshot: vi.fn(),
    createInstructionsInjectionTransform: vi.fn((opts: { registry: Registry }) => {
      capturedRegistry = opts.registry;
      return (body: unknown, ctx: unknown) => state.injectionTransform(body, ctx);
    }),
    get capturedRegistry() {
      return capturedRegistry;
    },
    resetCapturedRegistry() {
      capturedRegistry = null;
    },
  };
  return state;
});

vi.mock('../pi-provider-transport.js', async importOriginal => ({ ...await importOriginal<typeof import('../pi-provider-transport.js')>(), createPiProviderFetch: mockState.createPiProviderFetch, handlePiProviderRequest: mockState.handlePiProviderRequest }));

vi.mock('../../device-link/providerShareAvailabilityTransport.js', () => ({
  disableShareAvailability: () => { throw new Error('Unexpected standby-share mutation in proxy test'); },
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn(() => mockState.userData),
    getAppPath: vi.fn(() => process.cwd()),
  },
}));

vi.mock('../../model-access/gatewayKeyRejection.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../model-access/gatewayKeyRejection.js')>(),
  reportCindyGatewayKeyRejected: mockState.reportCindyGatewayKeyRejected,
}));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => mockState.logger,
  getLogLevel: () => mockState.logLevel,
  getLogDir: () => mockState.logDir,
}));

vi.mock('../grok-oauth-login.desktop.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../grok-oauth-login.desktop.js')>(), peekGrokAccessToken: () => 'fixture-xai-token' }));

vi.mock('../../usageBroadcaster.js', () => ({
  recordXaiRateLimitSnapshot: mockState.recordXaiRateLimitSnapshot,
}));

vi.mock('../../clientEndpointsService.js', async () => {
  const { TEST_CLIENT_ENDPOINTS } = await import('../../../test/vitest/clientEndpointsFixture');
  return {
    getClientEndpoint: (key: keyof typeof TEST_CLIENT_ENDPOINTS) => TEST_CLIENT_ENDPOINTS[key],
  };
});

vi.mock('../../model-access/effectiveEndpoint.js', async () => {
  const { TEST_XD_GATEWAY_BASE_URL } = await import('../../../test/vitest/clientEndpointsFixture');
  return { effectiveXdGatewayBaseUrl: () => mockState.gatewayBaseUrl || TEST_XD_GATEWAY_BASE_URL };
});

vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>();
  return {
    ...actual,
    createAnthropicCompatProxy: mockState.createAnthropicCompatProxy,
    createInstructionsInjectionTransform: mockState.createInstructionsInjectionTransform,
    createActiveStripTransform: (...args: Parameters<typeof actual.createActiveStripTransform>) =>
      mockState.realStripTransforms ? actual.createActiveStripTransform(...args) : (() => null),
    createThreadStripController: actual.createThreadStripController,
    createEncryptedContentRecoveryRule: (opts: { enabled: () => boolean }) => ({
      id: 'encrypted_content',
      enabled: opts.enabled,
      matches: (text: string) =>
        /invalid_encrypted_content|could not decrypt the provided encrypted_content/i.test(text),
      strip: () => null,
    }),
    createImageGenerationIdRecoveryRule: () => ({
      id: 'image_generation_id',
      enabled: () => true,
      matches: (text: string) =>
        /image generation items without [`']?id[`']? are not supported/i.test(text),
      strip: () => null,
    }),
    stripEncryptedContentFromBody: () => null,
    stripImageGenerationItemsWithoutIdFromBody: () => null,
    createResponsesItemIdLengthRecoveryRule: () => ({
      id: 'responses_item_id_length',
      enabled: () => true,
      matches: (text: string) =>
        /input\[\d+\]\.id[\s\S]{0,120}?(?:string too long|string_above_max_length)|string_above_max_length[\s\S]{0,120}?input\[\d+\]\.id/i.test(text),
      strip: () => null,
    }),
    shortenOversizedResponsesItemIdsFromBody: () => null,
    stripNonAnthropicFields: mockState.stripNonAnthropicFields,
    createInstructionsRegistry: () => {
      const map = new Map<string, string>();
      return {
        set: (threadId: string, text: string) => { map.set(threadId, text); },
        get: (threadId: string) => map.get(threadId),
        delete: (threadId: string) => { map.delete(threadId); },
        get size() { return map.size; },
      };
    },
  };
});

vi.mock('../oversized-attachment-recovery.js', async () => {
  const { recoverInlineAttachments, controlRequestSize } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  const createRequestSizeController: typeof import('../oversized-attachment-recovery.js').createRequestSizeController = (_resolveSession, preprocessor, resolveProvider) => mockState.requestSizeControllerFactory?.(_resolveSession, preprocessor, resolveProvider) ?? ({
    enabled: () => process.env.XDT_REQUEST_SIZE_CONTROL_DISABLE !== '1',
    format: ctx => ctx.url.includes('/responses') ? 'responses' : ctx.url.includes('/messages') ? 'anthropic' : ctx.url.includes('/chat/completions') ? 'chat' : null,
    control: (body, format, policy) => controlRequestSize(body, format, { ...policy, preprocessor, modelFamily: 'gpt' }, async () => '/tmp/preserved.png'),
  });
  return {
    createRequestSizeController,
    createAttachmentRecovery: () => () => (body: Parameters<typeof recoverInlineAttachments>[0], target: number) =>
      recoverInlineAttachments(body, target, { prepare: async () => '/tmp/preserved.png', commit: async () => {} }),
  };
});

vi.mock('@cindy/responses-chat-bridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/responses-chat-bridge')>(),
  createResponsesChatHandler: mockState.createResponsesChatHandler,
}));

vi.mock('@cindy/responses-anthropic-bridge', () => ({
  createResponsesAnthropicHandler: mockState.createResponsesAnthropicHandler,
}));

async function freshCodexProxyHost(realStripTransforms = false) {
  mockState.realStripTransforms = realStripTransforms;
  mockState.requestSizeControllerFactory = undefined;
  mockState.reportCindyGatewayKeyRejected.mockReset();
  mockState.gatewayBaseUrl = '';
  const host = await import('../codex-proxy-host.desktop.js');
  await host.disposeCodexProxy();
  host.resetCodexThreadUpstreamForTest();
  host.clearCodexProxyAuthInjection();
  host.setCodexProxyGatewayKeyReader(() => null);
  host.setCodexAppliedCustomProviderRoutes([]);
  for (const fn of Object.values(mockState.logger)) fn.mockClear();
  mockState.createAnthropicCompatProxy.mockReset();
  mockState.createResponsesChatHandler.mockClear();
  mockState.createResponsesAnthropicHandler.mockClear();
  mockState.createInstructionsInjectionTransform.mockClear();
  mockState.injectionTransform.mockReset();
  mockState.injectionTransform.mockReturnValue(null);
  mockState.stripNonAnthropicFields.mockReset();
  mockState.stripNonAnthropicFields.mockReturnValue(null);
  mockState.logLevel = 'debug';
  mockState.resetCapturedRegistry();
  return host;
}

beforeAll(async () => {
  await import('../codex-proxy-host.desktop.js');
}, process.platform === 'win32' ? 120_000 : 60_000);


async function runLocalRefusal(decision: unknown): Promise<{ status: number; body: { error?: { code?: string } } }> {
  const handler = (decision as { localHandler?: (args: { res: unknown }) => Promise<void> }).localHandler;
  if (typeof handler !== 'function') throw new Error('expected a local refusal handler');
  let status = 0;
  let raw = '';
  await handler({
    res: {
      writeHead: (code: number) => { status = code; },
      end: (chunk?: string) => { raw += chunk ?? ''; },
    },
  });
  return { status, body: JSON.parse(raw) };
}

describe('standalone Codex web search routing', () => {
  it('routes registered metadata threads without crossing providers or overriding explicit identities', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'codex/gpt-6.1-sol';
    const providers = [
      { id: 'search-magpie', session: 'search-session-a', thread: 'search-thread-a', upstream: 'https://magpie.example/v1' },
      { id: 'search-other', session: 'search-session-b', thread: 'search-thread-b', upstream: 'https://other.example/v1' },
    ];
    setCustomProviders(providers.map(({ id, upstream }) => buildUserProvider({
      id, name: id, runtimes: { codex: { baseUrl: upstream, models: [{ id: model, name: model }] } },
    })));
    setCustomProviderKeyReader(() => 'synthetic-search-test-key');
    for (const provider of providers) {
      host.registerComposed(provider.session, provider.thread, 'SYNTHETIC_TEST_INSTRUCTION');
      setSessionProvider(provider.session, provider.id);
    }
    host.registerChildThread(providers[1].thread, 'search-child-b');
    host.setCodexProxyAuthInjection('env-key');
    const metadata = (thread: string) => ({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread }) });
    const cases: Array<[string, Record<string, string>, string | null]> = [
      ['metadata-only search', metadata('search-thread-a'), providers[0].upstream],
      ['same model, second provider', metadata('search-thread-b'), providers[1].upstream],
      ['child thread, not body id', metadata('search-child-b'), providers[1].upstream],
      ['explicit thread wins', { ...metadata('search-thread-b'), 'thread-id': 'search-thread-a' }, providers[0].upstream],
      ['registered request id wins', { ...metadata('search-thread-b'), 'x-client-request-id': 'search-thread-a' }, providers[0].upstream],
      ['random request id does not hide metadata', { ...metadata('search-thread-a'), 'x-client-request-id': 'random-request-id' }, providers[0].upstream],
      ['case-insensitive header', { 'X-Codex-Turn-Metadata': JSON.stringify({ thread_id: 'search-thread-a' }) }, providers[0].upstream],
      ['unknown explicit thread wins', { ...metadata('search-thread-a'), 'thread-id': 'unregistered-thread' }, null],
      ['unregistered metadata', metadata('unregistered-thread'), null],
      ['invalid JSON', { 'x-codex-turn-metadata': '{' }, null],
      ['non-string thread', { 'x-codex-turn-metadata': JSON.stringify({ thread_id: 42 }) }, null],
      ['null metadata', { 'x-codex-turn-metadata': 'null' }, null],
      ['array metadata', { 'x-codex-turn-metadata': '[]' }, null],
      ['legacy thread header', { 'thread-id': 'search-thread-a' }, providers[0].upstream],
      ['legacy request id', { 'x-client-request-id': 'search-thread-b' }, providers[1].upstream],
      ['no identity', {}, null],
    ];
    try {
      const route = host.createModelRoutingTransform();
      for (const [name, headers, expected] of cases) {
        const decision = await route({
          id: 'search-thread-a', model, input: [], commands: { search_query: [{ q: 'public query' }] },
        }, { reqId: 1, method: 'POST', url: '/alpha/search', headers });
        expect(decision?.upstreamOverride ?? null, name).toBe(expected);
      }
    } finally {
      for (const provider of providers) {
        clearSessionProvider(provider.session);
        host.unregister(provider.session);
      }
      host.clearCodexProxyAuthInjection();
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
    }
  });
});

describe('withCodexUpstreamRecording', () => {
  const DEFAULT_UPSTREAM = 'https://gateway.example/v1';
  const ctxFor = (threadId?: string) => ({
    reqId: 1,
    method: 'POST',
    url: '/responses',
    headers: threadId ? { 'thread-id': threadId } : {},
  }) as never;

  it('records the override upstream origin for the request thread', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const wrapped = host.withCodexUpstreamRecording(
      () => ({ upstreamOverride: 'https://api.x.ai/v1' }),
      () => DEFAULT_UPSTREAM,
    );

    await wrapped({}, ctxFor('t-xai'));

    expect(host.getCodexThreadUpstreamOrigin('t-xai')).toBe('https://api.x.ai');
    expect(host.getCodexThreadUpstreamOrigin('t-other')).toBe(null);
  });

  it('falls back to the default upstream when the decision does not override it', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const wrapped = host.withCodexUpstreamRecording(() => null, () => DEFAULT_UPSTREAM);

    await wrapped({}, ctxFor('t-default'));

    expect(host.getCodexThreadUpstreamOrigin('t-default')).toBe('https://gateway.example');
  });

  it('records through an async decision and returns it unchanged', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const decision = { upstreamOverride: 'https://custom.provider:8443/v1' };
    const wrapped = host.withCodexUpstreamRecording(
      () => Promise.resolve(decision),
      () => DEFAULT_UPSTREAM,
    );

    await expect(wrapped({}, ctxFor('t-async'))).resolves.toBe(decision);
    expect(host.getCodexThreadUpstreamOrigin('t-async')).toBe('https://custom.provider:8443');
  });

  it('does not record for localHandler decisions or thread-less requests', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();

    const local = host.withCodexUpstreamRecording(
      () => ({ localHandler: { handle: async () => undefined } }) as never,
      () => DEFAULT_UPSTREAM,
    );
    await local({}, ctxFor('t-local'));
    expect(host.getCodexThreadUpstreamOrigin('t-local')).toBe(null);

    const plain = host.withCodexUpstreamRecording(() => null, () => DEFAULT_UPSTREAM);
    await plain({}, ctxFor(undefined));
    expect(host.getCodexThreadUpstreamOrigin('unknown')).toBe(null);
  });

  it('records the chat-bridge upstream even though it routes through a localHandler', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } =
      await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'kimi-moonshot',
        name: 'Kimi (Moonshot 中国大陆)',
        runtimes: {
          codex: {
            baseUrl: 'https://api.moonshot.cn/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'moonshot-key');
    host.registerComposed('session-kimi-diag', 'thread-kimi-diag', 'PRODUCT_PROMPT');
    setSessionProvider('session-kimi-diag', 'kimi-moonshot');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'kimi-k3' },
        { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-kimi-diag' } },
      ));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      expect(host.getCodexThreadUpstreamOrigin('thread-kimi-diag')).toBe('https://api.moonshot.cn');
    } finally {
      clearSessionProvider('session-kimi-diag');
      setCustomProviders([]);
    }
  });

  it('records the Anthropic bridge upstream even though it routes through a localHandler', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'anthropic-compatible',
        name: 'Anthropic Compatible',
        runtimes: {
          codex: {
            baseUrl: 'https://messages.provider.example/v1',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-compatible', name: 'Claude Compatible' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'provider-key');
    host.registerComposed('session-anthropic-diag', 'thread-anthropic-diag', 'PRODUCT_PROMPT');
    setSessionProvider('session-anthropic-diag', 'anthropic-compatible');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'claude-compatible' },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-anthropic-diag' },
        },
      ));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      expect(host.getCodexThreadUpstreamOrigin('thread-anthropic-diag')).toBe(
        'https://messages.provider.example',
      );
      const anthropicHandlerCalls = mockState.createResponsesAnthropicHandler.mock.calls as unknown as Array<[
        { promptCaching: boolean; automaticPromptCaching: boolean },
      ]>;
      const config = anthropicHandlerCalls.at(-1)?.[0];
      expect(config?.promptCaching).toBe(false);
      expect(config?.automaticPromptCaching).toBe(false);
    } finally {
      clearSessionProvider('session-anthropic-diag');
      setCustomProviders([]);
    }
  });

  it('never lets a recording failure affect forwarding', async () => {
    const host = await freshCodexProxyHost();
    host.resetCodexThreadUpstreamForTest();
    const decision = { upstreamOverride: 'https://api.x.ai/v1' };
    const wrapped = host.withCodexUpstreamRecording(
      () => decision,
      () => { throw new Error('endpoint unavailable'); },
    );

    expect(await wrapped({}, ctxFor('t-boom'))).toBe(decision);
  });
});

describe('codex gateway config', () => {
  it.each(['oauth-bearer', 'env-key', 'provider-oauth'] as const)('summary fallback preserves %s credentials and endpoint', async (mode) => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');
    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', mode);
    const provider = (id: string) => Object.fromEntries(args.filter(v => v.startsWith(`model_providers.${id}.`))
      .map(v => { const [key, ...value] = v.slice(`model_providers.${id}.`.length).split('='); return [key, value.join('=')]; }));
    const gateway = provider('cindy_gateway');
    expect(provider('cindy_summary')).toEqual({ ...gateway, name: '"Cindy Summary"' });
    expect(provider('cindy_codex').name).toBe('"OpenAI"');
  });

  it('所有认证模式都让缺少 model metadata 的 Codex 模型使用 CodeModeOnly', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    for (const mode of ['oauth-bearer', 'env-key', 'provider-oauth'] as const) {
      const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', mode);
      expect(args).toContain('features.code_mode_only=true');
    }
  });

  it.each(['oauth-bearer', 'env-key', 'provider-oauth'] as const)('%s 保留 Codex 技能描述', async (mode) => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');
    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', mode);
    expect(args).toContain('features.omit_skill_descriptions=false');
  });

  it('所有认证模式都开启 update_plan', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    for (const mode of ['oauth-bearer', 'env-key', 'provider-oauth'] as const) {
      const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', mode);
      expect(args).toContain('tools.update_plan.enabled=true');
    }
  });

  it('oauth-bearer 模式: requires_openai_auth, 不带 env_key', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', 'oauth-bearer');

    expect(args).toContain('model_providers.cindy_gateway.base_url="http://127.0.0.1:12345"');
    expect(args).toContain('model_providers.cindy_gateway.requires_openai_auth=true');
    expect(args).not.toContain('model_providers.cindy_gateway.env_key="XDT_CODEX_API_KEY"');
    expect(args).toContain('model_providers.cindy_gateway.supports_websockets=false');
  });

  it('oauth-bearer 模式: 追加 OpenAI 身份 provider(远端压缩)并关掉请求 zstd 压缩', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', 'oauth-bearer');

    expect(args).toContain('model_provider="cindy_gateway"');
    expect(args).toContain('model_providers.cindy_openai.name="OpenAI"');
    expect(args).toContain('model_providers.cindy_openai.base_url="http://127.0.0.1:12345"');
    expect(args).toContain('model_providers.cindy_openai.wire_api="responses"');
    expect(args).toContain('model_providers.cindy_openai.requires_openai_auth=true');
    expect(args).toContain('model_providers.cindy_openai.supports_websockets=true');
    expect(args).toContain('model_providers.cindy_codex.name="OpenAI"');
    expect(args).toContain('model_providers.cindy_codex.requires_openai_auth=true');
    expect(args).toContain('model_providers.cindy_codex.supports_websockets=false');
    expect(args).toContain('features.enable_request_compression=false');
  });

  it('env-key / provider-oauth 声明不被选中的 cindy_openai 占位(#8670: 老 thread resume 校验)', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    for (const mode of ['env-key', 'provider-oauth'] as const) {
      const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', mode);
      expect(args).toContain('model_providers.cindy_openai.name="OpenAI"');
      expect(args).toContain('model_providers.cindy_openai.base_url="http://127.0.0.1:12345"');
      expect(args).toContain('model_providers.cindy_openai.wire_api="responses"');
      expect(args).toContain('model_providers.cindy_openai.env_key="XDT_CODEX_API_KEY"');
      expect(args).toContain('model_providers.cindy_openai.supports_websockets=false');
      expect(args).not.toContain('model_providers.cindy_openai.requires_openai_auth=true');
      expect(args).not.toContain('model_providers.cindy_openai.supports_websockets=true');
      expect(args).toContain('model_providers.cindy_codex.name="OpenAI"');
      expect(args).toContain('model_providers.cindy_codex.env_key="XDT_CODEX_API_KEY"');
      expect(args).toContain('model_providers.cindy_codex.supports_websockets=false');
      expect(args).toContain('features.enable_request_compression=false');
    }
  });

  it('env-key 模式: env_key=XDT_CODEX_API_KEY, 不带 requires_openai_auth', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', 'env-key');

    expect(args).toContain('model_providers.cindy_gateway.env_key="XDT_CODEX_API_KEY"');
    expect(args).not.toContain('model_providers.cindy_gateway.requires_openai_auth=true');
    expect(args).toContain('model_providers.cindy_gateway.supports_websockets=false');
  });

  it('provider-oauth 模式: 仍用 env_key 占位,由 proxy 覆盖供应商 OAuth token', async () => {
    const { buildCodexProxySpawnArgs } = await import('../codex-gateway-config.desktop.js');

    const args = buildCodexProxySpawnArgs('http://127.0.0.1:12345', 'provider-oauth');

    expect(args).toContain('model_providers.cindy_gateway.env_key="XDT_CODEX_API_KEY"');
    expect(args).not.toContain('model_providers.cindy_gateway.requires_openai_auth=true');
    expect(args).toContain('model_providers.cindy_gateway.supports_websockets=false');
  });
});

describe('createCrossProviderCompactionCompatTransform', () => {
  it('preserves child ciphertext on GPT API routes even when recorded under a subscription parent', async () => {
    const host = await freshCodexProxyHost();
    const legacy = 'OLD_SUBSCRIPTION_COLLAB';
    const oldPart = { type: 'encrypted_content', encrypted_content: legacy };
    const freshPart = { type: 'encrypted_content', encrypted_content: 'NEW_API_COLLAB' };
    const readable = { type: 'input_text', text: 'readable result' };
    const mixed = { type: 'agent_message', id: 'amsg_old', author: 'worker', recipient: 'parent', content: [readable, oldPart, freshPart] };
    const opaque = { type: 'agent_message', content: [oldPart] };
    const reasoning = { type: 'reasoning', encrypted_content: legacy };
    const compaction = { type: 'compaction', encrypted_content: legacy };
    const tool = { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify(opaque) };
    const body = { model: 'openai/gpt-6-luna', input: [mixed, opaque, reasoning, compaction, tool] };
    const before = structuredClone(body);
    host.registerComposed('legacy-session', 'legacy-thread', 'PRODUCT_PROMPT');
    const transform = host.createCrossProviderCompactionCompatTransform();
    const ctx = { ...CTX_BASE, upstreamBase: 'https://gateway.example.com/v1', headers: { 'thread-id': 'legacy-thread' } };
    expect(transform(body, ctx)).toBeNull();
    expect(body).toEqual(before);
    expect(transform(body, { ...ctx, upstreamBase: 'https://chatgpt.com/backend-api/codex' })).toBeNull();
    expect(transform(body, { ...ctx, headers: { 'thread-id': 'unrelated-thread' } })).toBeNull();
    expect(host.registerChildThread('legacy-thread', 'child-thread')).toBe(true);
    expect(transform(body, { ...ctx, headers: { 'thread-id': 'child-thread' } })).toBeNull();
    const onlyNew = { model: body.model, input: [{ ...mixed, content: [freshPart] }] };
    expect(transform(onlyNew, ctx)).toBeNull();
    expect(transform(onlyNew, { ...ctx, headers: { 'thread-id': 'child-thread' } })).toBeNull();
    host.unregister('legacy-session');
    expect(transform(body, ctx)).toBeNull();
    expect(transform(body, { ...ctx, headers: { 'thread-id': 'child-thread' } })).toBeNull();
    host.registerComposed('new-session', 'legacy-thread', 'PRODUCT_PROMPT');
    expect(transform(body, ctx)).toBeNull();
    host.unregister('new-session');
  });
  const CTX_BASE = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 't-1' } };
  const compactionItem = { type: 'compaction', encrypted_content: 'ENC' };
  const contextCompactionItem = { type: 'context_compaction', id: 'cc_1', encrypted_content: 'ENC2' };
  const userMessage = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] };
  const agentMessage = {
    type: 'agent_message',
    author: 'researcher',
    recipient: 'parent',
    content: [
      { type: 'input_text', text: 'readable agent result' },
      { type: 'encrypted_content', encrypted_content: 'AGENT_ENC' },
    ],
  };
  const reasoningItem = {
    type: 'reasoning',
    content: null,
    summary: [],
    encrypted_content: 'REASONING_ENC',
  };

  it('同时降级 compaction 与 agent 消息密文，保留可读正文和 reasoning(非 GPT 模型)', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    const out = transform(
      {
        model: 'not-gpt-5',
        input: [compactionItem, contextCompactionItem, agentMessage, reasoningItem, userMessage],
      },
      { ...CTX_BASE, upstreamBase: 'https://gateway.example.com/v1' },
    ) as { input: Array<Record<string, unknown>> };

    expect(out).not.toBeNull();
    expect(out.input).toHaveLength(5);
    expect(out.input[0].type).toBe('message');
    expect(out.input[1].type).toBe('message');
    expect(JSON.stringify(out.input[0])).toContain('compacted into an encrypted snapshot');
    expect(out.input[2]).toEqual({
      type: 'agent_message',
      author: 'researcher',
      recipient: 'parent',
      content: [{ type: 'input_text', text: 'readable agent result' }],
    });
    expect(out.input[3]).toEqual(reasoningItem);
    expect(out.input[4]).toEqual(userMessage);
    expect(JSON.stringify(out.input)).not.toContain('AGENT_ENC');
    expect(JSON.stringify(out.input)).toContain('REASONING_ENC');
    expect(agentMessage.content).toHaveLength(2);
  });

  it('agent_message 只有密文时整条丢弃', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    const out = transform(
      {
        model: 'codex/claude-sonnet-4-6',
        input: [
          {
            type: 'agent_message',
            author: 'researcher',
            recipient: 'parent',
            content: [{ type: 'encrypted_content', encrypted_content: 'ONLY_ENC' }],
          },
          userMessage,
        ],
      },
      { ...CTX_BASE, upstreamBase: 'https://gateway.example.com/v1' },
    ) as { input: Array<Record<string, unknown>> };

    expect(out.input).toEqual([userMessage]);
  });

  it('ChatGPT 上游原样透传(远端压缩语义不受影响)', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    expect(transform(
      { model: 'claude-sonnet-4-6', input: [compactionItem, agentMessage, reasoningItem, userMessage] },
      { ...CTX_BASE, upstreamBase: 'https://chatgpt.com/backend-api/codex' },
    )).toBeNull();
  });

  it('版本化 gpt-* 与任意 */gpt-* 在所有 Responses Provider 原样透传父子 Agent 协作密文(大小写不敏感)', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.registerComposed('session-custom-gpt-parent', 'thread-custom-gpt-parent', 'PRODUCT_PROMPT');
    setSessionProvider('session-custom-gpt-parent', 'custom-gpt-pool');
    const parentToChildMessage = {
      type: 'agent_message',
      author: 'parent',
      recipient: 'researcher',
      content: [{ type: 'encrypted_content', encrypted_content: 'gAAAAA_PARENT_TO_CHILD_TASK' }],
    };

    try {
      const transform = host.createCrossProviderCompactionCompatTransform();
      for (const model of [
        'gpt-5.6-sol',
        'GPT-5.6-TERRA',
        'codex/gpt-5.6-sol',
        'OPENAI/GPT-5.6-TERRA',
        'custom/pool/gpt-5.6-sol',
      ]) {
        expect(transform(
          {
            model,
            input: [compactionItem, parentToChildMessage, agentMessage, userMessage],
          },
          {
            ...CTX_BASE,
            upstreamBase: 'https://custom-pool.example.com/v1',
            headers: {
              'thread-id': 'thread-custom-gpt-child',
              'x-openai-subagent': 'collab_spawn',
              'x-codex-parent-thread-id': 'thread-custom-gpt-parent',
            },
          },
        )).toBeNull();
      }
    } finally {
      host.unregister('session-custom-gpt-parent');
      clearSessionProvider('session-custom-gpt-parent');
    }
  });

  it('gpt-oss 与非版本化 gpt 标签仍删除父子 Agent 协作密文', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();
    for (const model of ['gpt-oss:20b', 'codex/gpt-oss:20b', 'gpt-image-1']) {
      const out = transform(
        { model, input: [agentMessage, userMessage] },
        { ...CTX_BASE, upstreamBase: 'https://custom-pool.example.com/v1' },
      ) as { input: Array<Record<string, unknown>> };
      expect(out.input).toEqual([
        {
          type: 'agent_message',
          author: 'researcher',
          recipient: 'parent',
          content: [{ type: 'input_text', text: 'readable agent result' }],
        },
        userMessage,
      ]);
      expect(JSON.stringify(out.input)).not.toContain('AGENT_ENC');
    }
  });

  it('keeps server-routed auto models fail-closed and logs the auto-route reason with rewrite counts', async () => {
    const host = await freshCodexProxyHost();
    const transform = host.createCrossProviderCompactionCompatTransform();
    for (const model of ['auto', 'auto/team-1']) {
      mockState.logger.info.mockClear();
      const out = transform(
        { model, input: [compactionItem, agentMessage, userMessage] },
        { ...CTX_BASE, upstreamBase: 'https://llm-api.cindy.com.cn/v1' },
      ) as { input: Array<Record<string, unknown>> };
      expect(out).not.toBeNull();
      expect(JSON.stringify(out.input)).not.toContain('AGENT_ENC');
      expect(mockState.logger.info).toHaveBeenCalledWith(
        expect.stringContaining('rewrote incompatible Codex history for server-routed auto model'),
      );
      const line = String(mockState.logger.info.mock.calls.at(-1)?.[0] ?? '');
      expect(line).toMatch(/reason\s+:\s+server-routed-auto/);
      expect(line).toMatch(/rewroteCompactionItems\s+:\s+1/);
      expect(line).toMatch(/strippedAgentMessageEncryptedParts\s+:\s+1/);
      expect(line).not.toContain('non-GPT model');
    }
  });

  it('upstreamBase 缺失时不改写(保守方向:宁可维持现状,不误伤 ChatGPT 请求)', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    expect(transform({ model: 'gpt-5.5', input: [compactionItem] }, CTX_BASE)).toBeNull();
  });

  it('无压缩块时零改写', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    expect(transform(
      { model: 'codex/gpt-5.5', input: [userMessage] },
      { ...CTX_BASE, upstreamBase: 'https://gateway.example.com/v1' },
    )).toBeNull();
  });

  it('不携带加密内容的 compaction 变体原样透传(只处理"上游解不开"的加密块)', async () => {
    const { createCrossProviderCompactionCompatTransform } = await import('../codex-proxy-host.desktop.js');
    const transform = createCrossProviderCompactionCompatTransform();

    expect(transform(
      { model: 'gpt-5.5', input: [{ type: 'context_compaction', id: 'cc_2' }, { type: 'compaction', encrypted_content: '' }] },
      { ...CTX_BASE, upstreamBase: 'https://gateway.example.com/v1' },
    )).toBeNull();
  });
});

describe('decideCodexRoute', () => {
  const CHATGPT = 'https://chatgpt.com/backend-api/codex';

  it('env-key spawn → 不 override(codex 已带 gateway key, 走默认上游)', async () => {
    const { decideCodexRoute } = await import('../codex-proxy-host.desktop.js');
    expect(decideCodexRoute({ model: 'gpt-5.5', authInjection: 'env-key', gatewayKey: 'k' })).toBeNull();
    expect(decideCodexRoute({ model: 'codex/gpt-5.5', authInjection: 'env-key', gatewayKey: 'k' })).toBeNull();
  });

  it.each([
    ['replaced', 'invalid-old', 'invalid-current', true],
    ['current', 'invalid-current', 'invalid-current', false],
    ['unknown', 'invalid-unknown', 'invalid-current', false],
    ['missing', null, 'invalid-current', false],
    ['no current key', 'invalid-old', null, false],
  ] as const)('env-key %s bearer: inference and control routes agree', async (_label, requestKey, gatewayKey, replaced) => {
    const host = await freshCodexProxyHost();
    const isReplaced = (key: string) => key === 'invalid-old';
    host.setCodexProxyGatewayKeyReader(() => gatewayKey, isReplaced);
    const expected = replaced ? { headerOverride: { authorization: `Bearer ${gatewayKey}` } } : null;
    expect(host.decideCodexRoute({
      model: 'gpt-5.5', authInjection: 'env-key', gatewayKey: gatewayKey,
      requestKey: requestKey, isReplacedGatewayKey: isReplaced,
    })).toEqual(expected);
    const headers: Record<string, string> = requestKey ? { authorization: `Bearer ${requestKey}` } : {};
    const route = host.createModelRoutingTransform('env-key');
    expect(await route(undefined, { reqId: 1, method: 'GET', url: '/models', headers })).toEqual(expected);
    expect(await route({ model: 'gpt-5.5' }, { reqId: 2, method: 'POST', url: '/responses', headers })).toEqual(expected);
    host.registerComposed('stale-key-session', 'stale-key-thread', 'PRODUCT_PROMPT');
    expect(await route({ model: 'gpt-5.5' }, { reqId: 3, method: 'POST', url: '/responses',
      headers: { ...headers, 'thread-id': 'stale-key-thread' },
    })).toEqual(expected);
    host.unregister('stale-key-session');
  });

  it.each([
    ['oauth-bearer', 'gpt-5.5', { upstreamOverride: CHATGPT }],
    ['oauth-bearer', 'codex/gpt-5.5', { headerOverride: { authorization: 'Bearer invalid-current' } }],
    ['provider-oauth', 'gpt-5.5', null],
  ] as const)('%s keeps its existing route with a recognized old bearer (%s)', async (authInjection, model, expected) => {
    const host = await freshCodexProxyHost();
    expect(host.decideCodexRoute({
      model, authInjection, gatewayKey: 'invalid-current', requestKey: 'invalid-old',
      isReplacedGatewayKey: () => true,
    })).toEqual(expected);
  });

  it('oauth-bearer + codex/ 折扣模型 → 换 gateway key', async () => {
    const { decideCodexRoute } = await import('../codex-proxy-host.desktop.js');
    expect(decideCodexRoute({ model: 'codex/gpt-5.5', authInjection: 'oauth-bearer', gatewayKey: 'gw' }))
      .toEqual({ headerOverride: { authorization: 'Bearer gw' } });
    expect(decideCodexRoute({ model: 'openai-codex/gpt-6.1-sol', authInjection: 'oauth-bearer', gatewayKey: 'gw' }))
      .toEqual({ headerOverride: { authorization: 'Bearer gw' } });
  });

  it('oauth-bearer + 普通模型 → override 到 ChatGPT, 不换 header(订阅默认)', async () => {
    const { decideCodexRoute } = await import('../codex-proxy-host.desktop.js');
    expect(decideCodexRoute({ model: 'gpt-5.5', authInjection: 'oauth-bearer', gatewayKey: 'gw' }))
      .toEqual({ upstreamOverride: CHATGPT });
  });

  it('oauth-bearer + codex/ 折扣但无 gateway key → null(passthrough)', async () => {
    const { decideCodexRoute } = await import('../codex-proxy-host.desktop.js');
    expect(decideCodexRoute({ model: 'codex/gpt-5.5', authInjection: 'oauth-bearer', gatewayKey: null })).toBeNull();
  });

  it('空 model → null', async () => {
    const { decideCodexRoute } = await import('../codex-proxy-host.desktop.js');
    expect(decideCodexRoute({ model: '', authInjection: 'oauth-bearer', gatewayKey: 'gw' })).toBeNull();
  });
});

describe('chatBridgeCapabilitiesForRoute', () => {
  it('drops per-thread response transforms when a bound session is released', async () => {
    const host = await freshCodexProxyHost();
    const { responsesItemIdStripController, responsesToolCallHistoryStripController } = await import('../thread-strip-controllers.js');
    host.registerComposed('session-release', 'thread-release', 'SYNTHETIC_TEST_INSTRUCTION');
    responsesItemIdStripController.markActive('thread-release', 'fixture');
    responsesToolCallHistoryStripController.markActive('thread-release', 'fixture');
    host.unregister('session-release');
    expect(responsesItemIdStripController.shouldStrip('thread-release')).toBe(false);
    expect(responsesToolCallHistoryStripController.shouldStrip('thread-release')).toBe(false);
  });

  it('fails closed before a pending target reaches the old custom local bridge', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const {
      setCustomProviderKeyReader,
      setPendingCredentialSwitchReader,
    } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'provider-a',
        name: 'Provider A',
        runtimes: {
          codex: {
            baseUrl: 'https://provider-a.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'shared-model', name: 'Shared Model' }],
          },
        },
      }),
    ]);
    const readKey = vi.fn(() => 'provider-a-key');
    setCustomProviderKeyReader(readKey);
    setPendingCredentialSwitchReader(() => ({
      model: 'shared-model',
      providerId: 'provider-b',
    }));
    host.registerComposed('session-pending-bridge', 'thread-pending-bridge', 'PRODUCT_PROMPT');
    setSessionProvider('session-pending-bridge', 'provider-a');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const body = { model: 'shared-model', input: [{ role: 'user', content: 'hello' }] };
      const ctx = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-pending-bridge' },
      };
      const decision = await Promise.resolve(host.createModelRoutingTransform()(body, ctx));
      expect(decision).toEqual({ localHandler: expect.any(Function) });
      expect(readKey).not.toHaveBeenCalled();
      expect(mockState.createResponsesChatHandler).not.toHaveBeenCalled();

      const writeHead = vi.fn();
      const end = vi.fn();
      await decision!.localHandler!({
        rawBody: Buffer.from(JSON.stringify(body)),
        parsedBody: body,
        ctx,
        res: { writeHead, end } as never,
      });
      expect(writeHead).toHaveBeenCalledWith(
        503,
        expect.objectContaining({ 'retry-after': '1' }),
      );
      expect(JSON.parse(end.mock.calls[0][0])).toMatchObject({
        error: { code: 'provider_switch_pending' },
      });
    } finally {
      host.unregister('session-pending-bridge');
      clearSessionProvider('session-pending-bridge');
      setPendingCredentialSwitchReader(() => undefined);
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it.each(['xhigh', 'disabled'])('keeps the native %s value on an explicit seven-level Chat route without a profile', async (effort) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const baseUrl = 'http://127.0.0.1:8080/v1';
    const model = buildUserProvider({ id: 'local', name: 'Local', runtimes: { codex: {
      baseUrl, wireProtocol: 'openai-chat', models: [{
        id: 'local', name: 'Local', reasoning: true,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      }],
    } } }).models.codex![0];
    const capabilities = chatBridgeCapabilitiesForRoute(baseUrl, model.id, undefined, undefined, model);
    const body = { model: model.id, input: 'fixture', reasoning: { effort } };
    expect(translateResponsesRequest(body, { capabilities })).toMatchObject({ reasoning_effort: effort });
  });

  it('only opts custom chat routes with declared levels into reasoning_effort', async () => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    const model = { id: 'local', name: 'Local', userModelConfig: { id: 'local', name: 'Local' },
      contextWindow: 8192, efforts: ['low', 'high'] as ('low' | 'high')[], defaultEffort: 'low' as const };
    const route = (override?: 'low-high' | 'omit') =>
      chatBridgeCapabilitiesForRoute('http://localhost:11434/v1', 'local', undefined, undefined,
        { ...model, reasoningOverride: override });
    expect(route().reasoningField).toBeUndefined();
    expect(route('low-high').reasoningField).toBe('reasoning_effort');
    expect(route('omit').reasoningField).toBe('none');
    const body = { model: 'local', input: 'hello', reasoning: { effort: 'high' } };
    expect(translateResponsesRequest(body, { capabilities: route('low-high') })).toMatchObject({ reasoning_effort: 'high' });
    expect(translateResponsesRequest(body, { capabilities: route('omit') })).not.toHaveProperty('reasoning_effort');
  });

  it('does not forward unsupported passthrough fields into the translator', async () => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    const capabilities = chatBridgeCapabilitiesForRoute(
      'https://api.deepseek.com/v1',
      'deepseek-chat',
    );
    expect(capabilities.reasoningField).toBeUndefined();
    expect(capabilities.passthroughFields).not.toContain('n');
    expect(capabilities.passthroughFields).not.toContain('logprobs');
    expect(capabilities.passthroughFields).not.toContain('top_logprobs');
  });

  it.each(['calls', 'notify-first', 'notify-last-sse', 'unrelated', 'valid', 'retry-fails'] as const)(
    'recovers duplicate Responses history without losing results or retrying unrelated errors: %s', async mode => {
    const host = await freshCodexProxyHost(true);
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const requests: Array<Record<string, unknown>> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(body);
      const input = body.input as Array<Record<string, unknown>>;
      const callIds = input.filter(item => item.type === 'function_call' || item.type === 'custom_tool_call').map(item => item.call_id);
      const outputIds = input.filter(item => item.type === 'function_call_output' || item.type === 'custom_tool_call_output').map(item => item.call_id);
      const hasDuplicateCall = new Set(callIds).size !== callIds.length;
      const hasDuplicateOutput = new Set(outputIds).size !== outputIds.length;
      if (hasDuplicateCall || hasDuplicateOutput || mode === 'valid' || mode === 'retry-fails') {
        const message = mode === 'calls'
          ? "Duplicate function_call_output for call_id 'call_retry'. Each function_call must have exactly one matching function_call_output"
          : mode === 'unrelated' ? 'Invalid model'
            : 'litellm.BadRequestError: NovaException - Duplicate tool output for call_id: call_exec';
        const error = JSON.stringify({ error: { message } });
        const sse = mode === 'notify-last-sse';
        res.writeHead(400, { 'content-type': sse ? 'text/event-stream' : 'application/json' });
        res.end(sse ? `event: error\ndata: ${error}\n\n` : error);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ output: [] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        upstream: upstreamUrl,
        resolveOutboundProxy: () => null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }),
    );
    const repeatedCalls = [
      { type: 'function_call', id: 'fc_1', call_id: 'call_retry', name: 'write', arguments: '{}' },
      { type: 'function_call_output', id: 'fco_1', call_id: 'call_retry', output: 'failed' },
      { type: 'function_call', id: 'fc_2', call_id: 'call_retry', name: 'write', arguments: '{}' },
      { type: 'function_call_output', id: 'fco_2', call_id: 'call_retry', output: 'succeeded' },
    ];
    const progress = { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'Still working' };
    const final = { ...progress, output: 'Script running with cell ID 42\nGenerated result' };
    const outputs = mode === 'notify-last-sse' ? [final, progress] : [progress, final];
    const reasoning = { type: 'reasoning', id: 'rs_history', encrypted_content: 'opaque-history', summary: [] };
    const history = mode === 'calls' ? repeatedCalls : [
      { type: 'custom_tool_call', call_id: 'call_exec', name: 'exec', input: 'script' },
      ...(mode === 'valid' ? [final] : outputs),
    ];
    const input = [reasoning, ...history];
    const expectedInput = [reasoning, ...(mode === 'calls' ? [
      repeatedCalls[0], repeatedCalls[1],
      { ...repeatedCalls[2], call_id: 'call_retry__cindy_dup_2' },
      { ...repeatedCalls[3], call_id: 'call_retry__cindy_dup_2' },
    ] : [history[0], { ...outputs[0], output: outputs.map(item => item.output).join('\n\n') }])];
    const post = (threadId = 'thread-7906') => new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(host.getCodexProxyEndpoint() + '/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'thread-id': threadId },
      }, res => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      });
      req.once('error', reject);
      req.end(JSON.stringify({ model: 'amazon/nova-pro-v1', input }));
    });

    try {
      await host.ensureCodexProxyReady();
      if (mode === 'unrelated' || mode === 'valid') {
        expect(await post()).toBe(400);
        expect(requests).toHaveLength(1);
        expect(requests[0]?.input).toEqual(input);
        expect(await post()).toBe(400);
        expect(requests).toHaveLength(2);
        expect(requests[1]?.input).toEqual(input);
        return;
      }
      expect(await post()).toBe(mode === 'retry-fails' ? 400 : 200);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.input).toEqual(input);
      expect(requests[1]?.input).toEqual(expectedInput);

      expect(await post()).toBe(mode === 'retry-fails' ? 400 : 200);
      expect(requests).toHaveLength(3);
      expect(requests[2]?.input).toEqual(requests[1]?.input);
      if (mode === 'notify-first') {
        expect(await post('thread-unaffected')).toBe(200);
        expect(requests).toHaveLength(5);
        expect(requests[3]?.input).toEqual(input);
        expect(requests[4]?.input).toEqual(expectedInput);
      }
    } finally {
      host.unregister('session-7906');
      const { responsesToolCallHistoryStripController } = await import('../thread-strip-controllers.js');
      responsesToolCallHistoryStripController.clear('thread-7906');
      responsesToolCallHistoryStripController.clear('thread-unaffected');
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      mockState.realStripTransforms = false;
    }
  });

  it.each([
    'https://api.moonshot.cn/v1',
    'https://api.moonshot.ai/v1/',
  ])('enables image_url only for Kimi K3 on official Moonshot host: %s', async (upstream) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    expect(chatBridgeCapabilitiesForRoute(upstream, 'kimi-k3').imageInput).toBe('image_url');
  });

  it.each([
    ['https://api.deepseek.com/v1', 'deepseek-v4-flash', 'reasoning_content'],
    ['https://api.deepseek.com', 'deepseek-chat', 'reasoning_content'],
    ['https://relay.example/v1', 'deepseek-v4-flash', undefined],
    ['http://api.deepseek.com/v1', 'deepseek-v4-flash', undefined],
    ['https://api.deepseek.com/v1', 'kimi-k3', undefined],
  ] as const)(
    'reasoning_content 历史回传只对官方 DeepSeek 路由开启 (#3441): %s %s → %s',
    async (upstream, model, expected) => {
      const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
      expect(chatBridgeCapabilitiesForRoute(upstream, model).reasoningHistoryField).toBe(expected);
    },
  );

  it.each([
    ['https://api.kimi.com/coding/v1', 'k3'],
    ['https://api.kimi.com/coding/v1/', 'k3-256k'],
    ['https://api.kimi.com/coding/v1', 'kimi-for-coding'],
    ['https://api.kimi.com/coding/v1', 'kimi-for-coding-highspeed'],
  ])('enables image_url for Kimi Code coding-plan route: %s / %s (#2732)', async (upstream, model) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    expect(chatBridgeCapabilitiesForRoute(upstream, model).imageInput).toBe('image_url');
  });

  it.each([
    ['cindy-local-ollama', 'http://127.0.0.1:11434/v1'],
    ['my-custom-ollama', 'http://127.0.0.1:11434/v1'],
    ['my-custom-ollama', 'http://localhost:8080/v1'],
    ['my-custom-lmstudio', 'http://[::1]:1234/v1'],
  ])('coalesces leading system for loopback chat upstreams: %s / %s (#3531)', async (providerId, upstream) => {
    const { chatBridgeSystemMessagePolicyForRoute } = await freshCodexProxyHost();
    expect(chatBridgeSystemMessagePolicyForRoute(providerId, upstream)).toBe('coalesce-leading');
  });

  it.each([
    ['my-custom-remote', 'https://api.example.com/v1'],
    ['my-custom-remote', 'https://127.example.com/v1'],
    ['my-custom-remote', 'not-a-url'],
  ])('keeps preserve for non-loopback chat upstreams: %s / %s (#3531)', async (providerId, upstream) => {
    const { chatBridgeSystemMessagePolicyForRoute } = await freshCodexProxyHost();
    expect(chatBridgeSystemMessagePolicyForRoute(providerId, upstream)).toBeUndefined();
  });

  it.each([
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-2-1-pro-260628'],
    ['https://ark.ap-southeast-1.volces.com/api/v3/', 'doubao-seed-1-6-vision-260615'],
  ])('enables image_url for Doubao Seed on official Volcengine Ark host: %s (#771)', async (upstream, model) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    expect(chatBridgeCapabilitiesForRoute(upstream, model).imageInput).toBe('image_url');
  });

  it.each([
    ['https://coding.dashscope.aliyuncs.com/v1', 'qwen3.7-plus'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.7-plus'],
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen3.7-plus'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'qwen3.8-max-preview'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'qwen3.6-flash'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'qwen3.6-plus'],
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen3.8-max'],
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen3.8-flash'],
  ])('enables image_url for Qwen on official DashScope host: %s / %s', async (upstream, model) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    expect(chatBridgeCapabilitiesForRoute(upstream, model).imageInput).toBe('image_url');
  });

  it.each([
    ['https://api.moonshot.cn/v1', 'kimi-k3'],
    ['https://api.moonshot.ai/v1', 'kimi-k2.7-code'],
    ['https://api.moonshot.cn/v1', 'kimi-k2.7-code-highspeed'],
    ['https://api.moonshot.cn/v1', 'kimi-k2.6'],
    ['https://api.moonshot.cn/v1', 'kimi-k3.1-pro'],
    ['https://api.moonshot.ai/v1', 'kimi-k3.1-pro-highspeed'],
    ['https://api.kimi.com/coding/v1', 'k3.2-flash'],
    ['https://api.kimi.com/coding/v1', 'k3.1-pro'],
    ['https://api.kimi.com/coding/v1', 'k3.1-pro-highspeed'],
    ['https://api.kimi.com/coding/v1', 'k3'],
    ['https://api.kimi.com/coding/v1', 'kimi-for-coding'],
  ])('translates image input for Kimi on its official route: %s / %s', async (upstream, model) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const imageUrl = 'data:image/png;base64,eA==';
    try {
      for (const modelRegistry of [BUNDLED_CATALOG.modelRegistry, {
        schemaVersion: 5 as const, updatedAt: BUNDLED_CATALOG.modelRegistry!.updatedAt, models: [],
      }]) {
        setActiveCatalog({ ...BUNDLED_CATALOG, modelRegistry });
        const capabilities = chatBridgeCapabilitiesForRoute(upstream, model);
        const translated = translateResponsesRequest({ model, input: [{ type: 'message', role: 'user',
          content: [{ type: 'input_image', image_url: imageUrl }],
        }] }, { capabilities });
        expect(translated.messages).toEqual([{ role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl } }] }]);
      }
    } finally {
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each(['empty', 'retired'] as const)('honors %s V6 declarations instead of restoring bundled image support', async (state) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const catalog = structuredClone(BUNDLED_CATALOG);
    const registry = catalog.modelRegistry!;
    registry.interfaceProfiles = state === 'empty' ? [] : registry.interfaceProfiles!.map(profile => ({ ...profile, retired: true }));
    try {
      setActiveCatalog(catalog);
      const capabilities = chatBridgeCapabilitiesForRoute('https://api.kimi.com/coding/v1', 'k3.1-pro');
      expect(capabilities.imageInput).toBeUndefined();
      expect(() => translateResponsesRequest({ model: 'k3.1-pro', input: [{ type: 'message', role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,eA==' }],
      }] }, { capabilities })).toThrow(/input_image/);
    } finally {
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each([
    ['https://api.moonshot.cn/v1', 'kimi-k2.5'],
    ['https://api.kimi.com.evil.example/coding/v1', 'k3.1-pro'],
    ['https://api.deepseek.com/v1', 'kimi-k3.1-pro'],
    ['http://api.kimi.com/coding/v1', 'k3'],
    ['https://api.kimi.com.evil.example/coding/v1', 'k3'],
    ['https://api.kimi.com/coding/v1', 'kimi-k3'],
    ['https://api.moonshot.cn/v1', 'kimi-for-coding'],
    ['https://api.moonshot.cn/v1', 'k3'],
    ['https://api.deepseek.com/v1', 'kimi-k3'],
    ['https://api.moonshot.cn.evil.example/v1', 'kimi-k3'],
    ['http://api.moonshot.cn/v1', 'kimi-k3'],
    ['not-a-url', 'kimi-k3'],
    ['https://api.deepseek.com/v1', 'deepseek-v4-pro'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'deepseek-v4-pro'],
    ['https://api.deepseek.com/v1', 'doubao-seed-2-1-pro-260628'],
    ['https://ark.cn-beijing.volces.com.evil.example/api/v3', 'doubao-seed-2-1-pro-260628'],
    ['http://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-2-1-pro-260628'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-1-5-pro-260101'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-1-0'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-seed-pro'],
    ['https://ark.cn-beijing.volces.com/api/v3', 'doubao-1-5-vision-pro'],
    ['http://coding.dashscope.aliyuncs.com/v1', 'qwen3.7-plus'],
    ['https://coding.dashscope.aliyuncs.com.evil.example/v1', 'qwen3.7-plus'],
    ['https://example.com/v1', 'qwen3.7-plus'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'qwen3-coder-next'],
  ])('keeps image input disabled for non-matching route %s / %s', async (upstream, model) => {
    const { chatBridgeCapabilitiesForRoute } = await freshCodexProxyHost();
    expect(chatBridgeCapabilitiesForRoute(upstream, model).imageInput).toBeUndefined();
  });

  it('passes image support into the handler for a preset-derived custom Kimi route', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'kimi-moonshot',
        name: 'Kimi (Moonshot 中国大陆)',
        runtimes: {
          codex: {
            baseUrl: 'https://api.moonshot.cn/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'moonshot-key');
    host.registerComposed('session-kimi-image', 'thread-kimi-image', 'PRODUCT_PROMPT');
    setSessionProvider('session-kimi-image', 'kimi-moonshot');
    host.setCodexProxyAuthInjection('env-key');

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      {
        model: 'kimi-k3',
        input: [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: 'data:image/png;base64,eA==' }],
        }],
      },
      {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-kimi-image' },
      },
    ));

    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    expect(mockState.createResponsesChatHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        upstreamBase: 'https://api.moonshot.cn/v1',
        capabilities: expect.objectContaining({ imageInput: 'image_url' }),
      }),
      expect.anything(),
    );
    const localHandler = (decision as {
      localHandler: (input: { rawBody: Buffer; parsedBody: unknown; res: unknown }) => Promise<void>;
    }).localHandler;
    const originalInstructions = [
      { type: 'input_text', text: 'BASE_PROMPT' },
      { type: 'input_image', image_url: 'data:image/png;base64,eA==' },
    ];
    const parsedBody = {
      model: 'kimi-k3',
      instructions: originalInstructions,
      input: 'hello',
    };
    const res = {};
    await localHandler({
      rawBody: Buffer.from(JSON.stringify(parsedBody)),
      parsedBody,
      res,
    });
    expect(mockState.createPiProviderFetch).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: 'moonshot-key', row: expect.objectContaining({ id: 'kimi-k3', supportsImageInput: true }),
    }));
    expect(mockState.handlePiProviderRequest).toHaveBeenCalledWith(expect.any(Function), {
      ...parsedBody,
      instructions: [...originalInstructions, { type: 'input_text', text: '\n\nPRODUCT_PROMPT' }],
    }, res);

    clearSessionProvider('session-kimi-image');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it.each([
    { auth: 'oauth', model: 'k3' },
    { auth: 'oauth', model: 'k3[1m]' },
    { auth: 'api-key', model: 'k3' },
    { auth: 'api-key', model: 'k3[1m]' },
    { auth: 'api-key', model: 'k3[1m]', child: true },
    { auth: 'api-key', model: 'k3', native: true },
    { auth: 'api-key', model: 'k3', upstream: 'https://api.openai.com/v1' },
    { auth: 'oauth', model: 'k3', upstream: 'https://api.kimi.com.evil.example/coding/v1' },
    { auth: 'api-key', model: 'k3', upstream: 'https://api.kimi.com/coding/v10', child: true },
  ])('orders Kimi local bridge history for $auth / $model / child=$child / upstream=$upstream / native=$native', async ({ auth, model, child, upstream, native }) => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider, providerPresetOAuth } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader, setOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([buildUserProvider({
      id: 'kimi-history', name: 'Kimi',
      ...(auth === 'oauth' ? { auth: { method: 'oauth' as const, oauth: providerPresetOAuth('kimi')! } } : {}),
      runtimes: { codex: { baseUrl: upstream ?? 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat', models: [
        { id: model, name: model, ...(native ? { api: 'openai-completions' as const } : {}) },
      ] } },
    })]);
    setCustomProviderKeyReader(() => 'fixture-kimi-key');
    setOAuthTokenReader(() => 'fixture-kimi-oauth');
    host.registerComposed('session-kimi-history', 'thread-kimi-history', 'PRODUCT_PROMPT',
      child ? { subagentRoute: { providerId: 'kimi-history', catalogModel: model } } : undefined);
    setSessionProvider('session-kimi-history', child ? 'openai' : 'kimi-history');
    host.setCodexProxyAuthInjection('oauth-bearer');
    const call = { type: 'function_call', name: 'read', call_id: 'exec:83', arguments: '{}' };
    const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] };
    const output = { type: 'function_call_output', call_id: 'exec:83', output: 'result' };
    const second = { ...call, call_id: 'exec:84' };
    const secondOutput = { ...output, call_id: 'exec:84', output: 'second result' };
    try {
      for (const scenario of [
        { url: '/responses', input: [call, second, output, assistant, secondOutput],
          expected: upstream ? [call, second, output, assistant, secondOutput] : [call, second, output, secondOutput, assistant] },
        { url: '/responses', input: [assistant], expected: [assistant] },
        { url: '/responses/compact', input: [call, assistant, output], expected: [call, assistant, output] },
      ]) {
        mockState.handlePiProviderRequest.mockClear();
        const body = { model: child ? 'gpt-5.6-sol' : model, input: scenario.input };
        const snapshot = structuredClone(body);
        const headers: Record<string, string> = child ? {
          'thread-id': 'thread-kimi-history-child', 'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-kimi-history',
        } : { 'thread-id': 'thread-kimi-history' };
        const ctx = { reqId: 10024, method: 'POST', url: scenario.url, headers };
        const decision = await host.createModelRoutingTransform()(body, ctx);
        if (!decision?.localHandler) throw new Error('expected Kimi local handler');
        await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: {} as never });
        if (native) {
          expect(mockState.handlePiProviderRequest).toHaveBeenCalledWith(expect.any(Function),
            expect.objectContaining({ model, input: scenario.expected }), expect.anything());
        } else {
          const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value;
          if (!upstream && scenario.expected.length === 5 && scenario.url === '/responses') {
            const sent = bridge!.handle.mock.calls.at(-1)![0].parsedBody;
            const chat = translateResponsesRequest(sent);
            expect(chat.messages.filter(message => message.role === 'tool')).toEqual([
              { role: 'tool', tool_call_id: 'exec:83', content: 'result' },
              { role: 'tool', tool_call_id: 'exec:84', content: 'second result' },
            ]);
            expect(chat.messages.slice(-4)).toMatchObject([
              { role: 'assistant', tool_calls: [{ id: 'exec:83' }, { id: 'exec:84' }] },
              { role: 'tool', tool_call_id: 'exec:83' },
              { role: 'tool', tool_call_id: 'exec:84' },
              { role: 'assistant', content: 'Checking.' },
            ]);
          }
          expect(bridge?.handle).toHaveBeenCalledWith(expect.objectContaining({
            parsedBody: expect.objectContaining({ model, input: scenario.expected }),
          }));
        }
        expect(body).toEqual(snapshot);
      }
    } finally {
      host.unregister('session-kimi-history');
      clearSessionProvider('session-kimi-history');
      setCustomProviderKeyReader(() => null);
      setOAuthTokenReader(() => null);
      setCustomProviders([]);
    }
  });

  it.each<{ model: string; upstream: string; role: string; oauth?: boolean }>([
    ...['k3', 'k3-256k', 'k3.2-flash', 'k3.1-pro-highspeed', 'kimi-for-coding', 'kimi-for-coding-highspeed']
      .map(model => ({ model, upstream: 'https://api.kimi.com/coding/v1', role: 'system' })),
    { model: 'k3', upstream: 'https://api.kimi.com/coding/v1', role: 'system', oauth: true },
    { model: 'k3', upstream: 'https://api.kimi.com.evil.example/coding/v1', role: 'developer' },
    { model: 'k3', upstream: 'https://api.kimi.com/coding/v10', role: 'developer' },
    { model: 'k3', upstream: 'http://api.kimi.com/coding/v1', role: 'developer' },
    { model: 'k3', upstream: 'https://other-provider.example/v1', role: 'developer' },
  ])('serializes the Codex native Chat instruction role for $model at $upstream / oauth=$oauth', async ({ model, upstream, role, oauth }) => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider, providerPresetOAuth } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader, setOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const transport = await vi.importActual<typeof import('../pi-provider-transport.js')>('../pi-provider-transport.js');
    const provider = buildUserProvider({ id: 'kimi-role', name: 'Renamed connection',
      ...(oauth ? { auth: { method: 'oauth' as const, oauth: providerPresetOAuth('kimi')! } } : {}), runtimes: {
      codex: { baseUrl: upstream, wireProtocol: 'openai-chat', models: [
        { id: model, name: model, api: 'openai-completions', efforts: ['high'], defaultEffort: 'high' },
      ] },
    } });
    const originalProvider = structuredClone(provider);
    setCustomProviders([provider]);
    setCustomProviderKeyReader(() => 'fixture-key');
    setOAuthTokenReader(() => 'fixture-oauth');
    host.registerComposed('session-kimi-role', 'thread-kimi-role', 'PRODUCT_PROMPT');
    setSessionProvider('session-kimi-role', provider.id);
    host.setCodexProxyAuthInjection('env-key');
    try {
      const body = { model, instructions: 'BASE_PROMPT', input: 'Reply OK', stream: true };
      const ctx = { reqId: 10370, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-kimi-role' } };
      const decision = await host.createModelRoutingTransform()(body, ctx);
      if (!decision?.localHandler) throw new Error('expected native Chat handler');
      await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: {} as never });
      const options = vi.mocked(mockState.createPiProviderFetch as typeof transport.createPiProviderFetch).mock.lastCall?.[0];
      const request = vi.mocked(mockState.handlePiProviderRequest as typeof transport.handlePiProviderRequest).mock.lastCall?.[1];
      if (!options || !request) throw new Error('native dispatch was not exercised');
      let outbound: Record<string, unknown> | undefined;
      const fetch = transport.createPiProviderFetch({ ...options, fetchImpl: async (_url, init) => {
        outbound = JSON.parse(String(init?.body));
        return new Response('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      } });
      const response = await fetch('https://unused.invalid', { body: JSON.stringify(request) });
      expect(await response.text()).toContain('response.completed');
      expect(outbound?.messages).toEqual([
        { role, content: 'BASE_PROMPT\n\nPRODUCT_PROMPT' },
        { role: 'user', content: [{ type: 'text', text: 'Reply OK' }] },
      ]);
      expect(provider).toEqual(originalProvider);
    } finally {
      host.unregister('session-kimi-role');
      clearSessionProvider('session-kimi-role');
      setCustomProviderKeyReader(() => null);
      setOAuthTokenReader(() => null);
      setCustomProviders([]);
    }
  });

  it('strips agent message ciphertext before a cross-provider Chat bridge request', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'history-chat-provider',
        name: 'History Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://chat-provider.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'history-model', name: 'History Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'history-provider-key');
    host.registerComposed('session-history-chat', 'thread-history-chat', 'PRODUCT_PROMPT');
    setSessionProvider('session-history-chat', 'history-chat-provider');
    host.setCodexProxyAuthInjection('env-key');

    const parsedBody = {
      model: 'history-model',
      input: [
        {
          type: 'agent_message',
          author: 'researcher',
          recipient: 'parent',
          content: [
            { type: 'input_text', text: 'readable result' },
            { type: 'encrypted_content', encrypted_content: 'AGENT_ENC' },
          ],
        },
        {
          type: 'agent_message',
          author: 'researcher',
          recipient: 'parent',
          content: [{ type: 'encrypted_content', encrypted_content: 'ONLY_ENC' }],
        },
        {
          type: 'reasoning',
          content: null,
          summary: [],
          encrypted_content: 'REASONING_ENC',
        },
      ],
    };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-history-chat' },
    };

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        parsedBody,
        ctx,
      ));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      if (!decision?.localHandler) throw new Error('expected Chat bridge local handler');

      const res = {} as never;
      await decision.localHandler({
        rawBody: Buffer.from(JSON.stringify(parsedBody)),
        parsedBody,
        ctx,
        res,
      });
      const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
        | { handle: ReturnType<typeof vi.fn> }
        | undefined;
      expect(bridge?.handle).toHaveBeenCalledWith({
        parsedBody: {
          ...parsedBody,
          instructions: 'PRODUCT_PROMPT',
          input: [
            {
              type: 'agent_message',
              author: 'researcher',
              recipient: 'parent',
              content: [{ type: 'input_text', text: 'readable result' }],
            },
            parsedBody.input[2],
          ],
        },
        requestHeaders: ctx.headers,
        res,
      });
    } finally {
      clearSessionProvider('session-history-chat');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('strips parent-to-child ciphertext when a versioned GPT model uses the Chat bridge', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'OPENAI/GPT-5.6-SOL';
    setCustomProviders([
      buildUserProvider({
        id: 'gpt-history-chat-provider',
        name: 'GPT History Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://gpt-chat-provider.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: model, name: 'Custom GPT' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'gpt-history-provider-key');
    host.registerComposed('session-gpt-history-chat', 'thread-gpt-history-chat', 'PRODUCT_PROMPT');
    setSessionProvider('session-gpt-history-chat', 'gpt-history-chat-provider');
    host.setCodexProxyAuthInjection('env-key');

    const parentToChildMessage = {
      type: 'agent_message',
      author: 'parent',
      recipient: 'researcher',
      content: [{ type: 'encrypted_content', encrypted_content: 'gAAAAA_PARENT_TO_CHILD_TASK' }],
    };
    const parsedBody = { model, input: [parentToChildMessage] };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-gpt-history-chat' },
    };

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(parsedBody, ctx));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      if (!decision?.localHandler) throw new Error('expected GPT Chat bridge local handler');

      const res = {} as never;
      await decision.localHandler({
        rawBody: Buffer.from(JSON.stringify(parsedBody)),
        parsedBody,
        ctx,
        res,
      });
      const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
        | { handle: ReturnType<typeof vi.fn> }
        | undefined;
      expect(bridge?.handle).toHaveBeenCalledWith({
        parsedBody: {
          ...parsedBody,
          instructions: 'PRODUCT_PROMPT',
          input: [],
        },
        requestHeaders: ctx.headers,
        res,
      });
    } finally {
      clearSessionProvider('session-gpt-history-chat');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('routes a custom Codex Anthropic Messages runtime to the local bridge with provider-owned auth', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'custom-anthropic',
        name: 'Custom Anthropic',
        runtimes: {
          codex: {
            baseUrl: 'https://api.anthropic.com',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'anthropic-key');
    host.registerComposed('session-anthropic', 'thread-anthropic', 'PRODUCT_PROMPT');
    setSessionProvider('session-anthropic', 'custom-anthropic');
    host.setCodexProxyAuthInjection('env-key');

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      {
        model: 'claude-sonnet-4-6',
        input: [{ role: 'user', content: 'hello' }],
      },
      {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-anthropic' },
      },
    ));

    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    const body = { model: 'claude-sonnet-4-6', input: [{ role: 'user', content: 'hello' }] };
    await (decision as { localHandler: (input: unknown) => Promise<void> }).localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, res: {} });
    expect(mockState.createPiProviderFetch).toHaveBeenCalledWith(expect.objectContaining({
      apiKey: 'anthropic-key', row: expect.objectContaining({ id: 'claude-sonnet-4-6', execution: { pi: expect.objectContaining({
        api: 'anthropic-messages', compat: expect.objectContaining({ supportsStrictTools: true }),
      }) } }),
      headers: expect.objectContaining({ 'anthropic-beta': 'context-1m-2025-08-07' }),
    }));

    clearSessionProvider('session-anthropic');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it.each([
    ...['individual', 'business', 'enterprise'].flatMap(account => ['anthropic-messages', 'openai-responses', 'openai-completions']
      .map(api => ({ account, api, discovered: false, transparent: false }))),
    { account: 'business', api: 'openai-responses', discovered: true, transparent: false },
    { account: 'business', api: 'openai-responses', discovered: true, transparent: true },
  ])('keeps the Copilot adapter for $api on the $account host (discovered: $discovered, transparent: $transparent)', async ({ account, api, discovered, transparent }) => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { buildUserProvider, providerPresetOAuth, PROVIDER_MODEL_CATALOG, providerModelAdapterId,
      parseModelsListResponse, mergeDiscoveredRuntimeModels } = await import('@cindy/model-providers');
    const row = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(model => api === 'openai-completions'
      ? model.id === 'gemini-4-carbon' : model.execution.pi.api === api)!;
    const token = `fixture-token;proxy-ep=proxy.${account}.githubcopilot.com;`;
    const modelId = discovered ? 'gpt-6.2-sol' : row.id;
    const requestPath = '/v1/responses';
    const upstream = transparent ? 'https://api.business.githubcopilot.com' : row.upstream;
    const models = discovered ? mergeDiscoveredRuntimeModels([], parseModelsListResponse(
      { data: [{ id: modelId, supported_endpoints: ['/responses'] }] }, row.upstream + '/models',
    )!) : [{ id: row.id, name: row.name, ...(api === 'openai-completions' ? {} : { api: api as 'anthropic-messages' | 'openai-responses' }) }];
    setCustomProviders([buildUserProvider({ id: 'copilot-account', name: 'Copilot',
      auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
      runtimes: { codex: { baseUrl: upstream, catalogPresetId: 'github-copilot',
        ...(transparent ? { requestPath } : {}),
        wireProtocol: api === 'openai-completions' ? 'anthropic-messages' : api as 'anthropic-messages' | 'openai-responses',
        models } },
    })]);
    setOAuthTokenReader(() => token);
    host.registerComposed('session-copilot', 'thread-copilot', 'PRODUCT_PROMPT');
    setSessionProvider('session-copilot', 'copilot-account');
    host.setCodexProxyAuthInjection('env-key');
    try {
      const body = { model: modelId, input: [{ role: 'user', content: 'hello' }] };
      const decision = await host.createModelRoutingTransform()(body, {
        reqId: 1, method: 'POST', url: '/responses', headers: {
          'thread-id': 'thread-copilot',
          ...(transparent ? { 'editor-version': 'fixture-editor' } : {}),
        },
      });
      if (transparent) {
        expect(decision?.localHandler).toBeUndefined();
        expect(decision?.pathOverride).toBe(requestPath);
        const headers = new Headers(decision?.headerOverride);
        expect(headers.get('editor-version')).toBeNull();
        expect(headers.get('copilot-integration-id')).toBe('vscode-chat');
        return;
      }
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      await (decision as { localHandler: (input: unknown) => Promise<void> }).localHandler({
        rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, res: {},
      });
      expect(mockState.createPiProviderFetch).toHaveBeenLastCalledWith(expect.objectContaining({
        apiKey: token,
        upstream: `https://api.${account}.githubcopilot.com`,
        copilotOAuth: true,
        row: expect.objectContaining({ id: modelId, upstream: row.upstream }),
      }));
      const nativeOptions = (mockState.createPiProviderFetch.mock.calls as unknown as Array<[{ row: typeof row }]>).at(-1)![0];
      expect(providerModelAdapterId(nativeOptions.row)).toBe('github-copilot');
      expect(nativeOptions.row.execution.pi.api).toBe(api);
    } finally {
      clearSessionProvider('session-copilot');
      setOAuthTokenReader(() => null);
      setCustomProviders([]);
    }
  });

  it.each([
    ['gemini-5-carbon', '/chat/completions', 'openai-completions', 'individual'],
    ['claude-opus-6', '/v1/messages', 'anthropic-messages', 'individual'],
    ['future-chat-only', '/chat/completions', 'openai-completions', 'business'],
    ['future-messages-only', '/v1/messages', 'anthropic-messages', 'business'],
  ] as const)('sends %s with Copilot SDK identity only to its official account', async (id, path, api, account) => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { buildUserProvider, providerPresetOAuth, parseModelsListResponse, mergeDiscoveredRuntimeModels,
      PROVIDER_MODEL_CATALOG } = await import('@cindy/model-providers');
    const transport = await vi.importActual<typeof import('../pi-provider-transport.js')>('../pi-provider-transport.js');
    const official = `https://api.${account}.githubcopilot.com`;
    const models = mergeDiscoveredRuntimeModels([], parseModelsListResponse(
      { data: [{ id, supported_endpoints: [path] }] }, official + '/models',
    )!);
    const defaults = PROVIDER_MODEL_CATALOG.providers['github-copilot'].find(row => row.execution.pi.api === api)!.execution.pi.headers!;
    setOAuthTokenReader(() => 'fixture-token');
    host.registerComposed('session-future', 'thread-future', 'PRODUCT_PROMPT');
    setSessionProvider('session-future', 'copilot-account');
    host.setCodexProxyAuthInjection('env-key');
    try {
      for (const baseUrl of [official + '.example.org', official]) {
        const isAccount = baseUrl === official;
        setCustomProviders([buildUserProvider({ id: 'copilot-account', name: 'Copilot',
          auth: { method: 'oauth', oauth: providerPresetOAuth('github-copilot')! },
          runtimes: { codex: { baseUrl, wireProtocol: 'openai-responses', catalogPresetId: 'github-copilot',
            models: isAccount ? models : models.map(model => ({ ...model, api })) } },
        })]);
        const body = { model: id, input: 'hello' };
        const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-future' } };
        const decision = await host.createModelRoutingTransform()(body, ctx);
        if (!decision?.localHandler) throw new Error('expected a native model handler');
        await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: {} as never });
        const options = vi.mocked(createPiProviderFetch).mock.lastCall![0];
        const request = vi.mocked(handlePiProviderRequest).mock.lastCall![1];
        const outbound = vi.fn<typeof fetch>(async () => new Response('{}', { status: 400 }));
        const send = transport.createPiProviderFetch({ ...options, fetchImpl: outbound });
        await (await send('https://unused.invalid', { body: JSON.stringify(request) })).text();
        expect(outbound).toHaveBeenCalledTimes(1);
        const [url, init] = outbound.mock.calls[0];
        expect(String(url).split('?')[0]).toBe(baseUrl + path);
        const headers = new Headers(init?.headers);
        expect(headers.get('x-initiator')).toBe(isAccount ? 'user' : null);
        expect(headers.get('openai-intent')).toBe(isAccount ? 'conversation-edits' : null);
        for (const [name, value] of Object.entries(defaults)) {
          if (isAccount) expect(headers.get(name)).toBe(value);
          else if (name.toLowerCase() === 'user-agent') expect(headers.get(name)).not.toBe(value);
          else expect(headers.get(name)).toBeNull();
        }
      }
    } finally {
      host.unregister('session-future');
      clearSessionProvider('session-future');
      setOAuthTokenReader(() => null);
      setCustomProviders([]);
    }
  });

  it('refuses a Codex session pinned to the Claude subscription locally, never borrowing Claude.ai credentials', async () => {
    const host = await freshCodexProxyHost();
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const tokenReader = vi.fn(() => Promise.resolve('claude-subscription-token'));
    setProviderOAuthTokenReader(tokenReader);
    host.registerComposed(
      'session-anthropic-subscription',
      'thread-anthropic-subscription',
      'PRODUCT_PROMPT',
    );
    setSessionProvider('session-anthropic-subscription', 'anthropic');
    host.setCodexProxyAuthInjection('oauth-bearer');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: 'claude-opus-5',
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': 'thread-anthropic-subscription',
            authorization: 'Bearer codex-openai-token-must-not-leak',
          },
        },
      ));

      expect(decision).not.toHaveProperty('upstreamOverride');
      const refusal = await runLocalRefusal(decision);
      expect(refusal.status).toBe(403);
      expect(refusal.body.error?.code).toBe('anthropic_subscription_claude_code_only');
      expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();
      expect(tokenReader).not.toHaveBeenCalled();
    } finally {
      clearSessionProvider('session-anthropic-subscription');
      setProviderOAuthTokenReader(() => null);
    }
  });

  it('refreshes non-Anthropic provider OAuth without applying Claude.ai credentials or policy', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const catalog = structuredClone(BUNDLED_CATALOG);
    const xai = catalog.providers.find((provider) => provider.id === 'xai');
    if (!xai?.routing.codex) throw new Error('expected bundled xAI Codex route');
    xai.routing.codex = {
      ...xai.routing.codex,
      wireProtocol: 'anthropic-messages',
    };
    setActiveCatalog(catalog);
    const tokenReader = vi.fn((providerId: string, agent: string, options?: { forceRefresh?: boolean }) => (
      providerId === 'xai' && agent === 'codex'
        ? options?.forceRefresh ? 'xai-refreshed-token' : 'xai-initial-token'
        : null
    ));
    setProviderOAuthTokenReader(tokenReader);
    host.registerComposed('session-xai-anthropic-wire', 'thread-xai-anthropic-wire', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-anthropic-wire', 'xai');
    host.setCodexProxyAuthInjection('oauth-bearer');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: 'xai/grok-4.3',
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-xai-anthropic-wire' },
        },
      ));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      const anthropicHandlerCalls = mockState.createResponsesAnthropicHandler.mock.calls as unknown as Array<[
        {
          authMode: string;
          buildHeaders: () => Promise<Record<string, string>>;
          refreshHeaders: (input: {
            status: 401 | 403;
            body: string;
            requestHeaders: Readonly<Record<string, string>>;
          }) => Promise<Record<string, string> | null>;
        },
      ]>;
      const config = anthropicHandlerCalls.at(-1)?.[0];
      expect(config).toBeDefined();
      if (!config) throw new Error('xAI Anthropic bridge config was not captured');
      expect(config.authMode).toBe('api-key');
      const initialHeaders = await config.buildHeaders();
      expect(initialHeaders.authorization).toBe('Bearer xai-initial-token');
      expect(initialHeaders).not.toHaveProperty('x-app');
      expect(initialHeaders).not.toHaveProperty('x-claude-code-session-id');

      const refreshedHeaders = await config.refreshHeaders({
        status: 401,
        body: 'expired',
        requestHeaders: initialHeaders,
      });
      expect(refreshedHeaders?.authorization).toBe('Bearer xai-refreshed-token');
      expect(refreshedHeaders).not.toHaveProperty('x-app');
      expect(tokenReader).toHaveBeenLastCalledWith('xai', 'codex', {
        forceRefresh: true,
        staleToken: 'xai-initial-token',
      });
      expect(tokenReader.mock.calls.some(([providerId]) => providerId === 'anthropic')).toBe(false);
    } finally {
      clearSessionProvider('session-xai-anthropic-wire');
      setProviderOAuthTokenReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('does not project an XD Claude-only model into Codex or create an Anthropic bridge', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{
      id: 'claude-only',
      name: 'Claude Only',
      contextWindow: 200_000,
      agents: ['claude-code'],
      perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
    }]);
    host.setCodexProxyGatewayKeyReader(() => 'xd-gateway-key');
    host.registerComposed('session-xd-no-projection', 'thread-xd-no-projection', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-no-projection', 'xd');
    host.setCodexProxyAuthInjection('env-key');

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      {
        model: 'claude-only[1m]',
        input: [{ role: 'user', content: 'hello' }],
      },
      {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-no-projection' },
      },
    ));

    expect(decision).toBeNull();
    expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();

    host.unregister('session-xd-no-projection');
    clearSessionProvider('session-xd-no-projection');
    setXdGatewayModels([]);
    host.setCodexProxyGatewayKeyReader(() => null);
  });

  it('does not implicitly select XD for a model that v3 only assigns to Claude Code', async () => {
    const host = await freshCodexProxyHost();
    const { getActiveCatalog, setXdGatewayModels } = await import('../active-catalog.js');
    const { setProviderViewsReader } = await import('../provider-route.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{
      id: 'claude-implicit-xd',
      name: 'Implicit XD Claude',
      contextWindow: 200_000,
      agents: ['claude-code'],
      perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
    }]);
    setProviderViewsReader(async () => getActiveCatalog().providers.map((provider) => ({
      ...provider,
      connected: provider.id === 'xd',
    })));
    host.setCodexProxyGatewayKeyReader(() => 'xd-gateway-key');
    host.registerComposed(
      'session-implicit-xd',
      'thread-implicit-xd',
      'PRODUCT_PROMPT',
    );
    clearSessionProvider('session-implicit-xd');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: 'claude-implicit-xd[1m]',
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-implicit-xd' },
        },
      ));

      expect(decision).toBeNull();
      expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();
    } finally {
      host.unregister('session-implicit-xd');
      clearSessionProvider('session-implicit-xd');
      setXdGatewayModels([]);
      setProviderViewsReader(async () => []);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('does not read live ProviderView credentials for a native Codex model', async () => {
    const host = await freshCodexProxyHost();
    const { setProviderViewsReader } = await import('../provider-route.js');
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    const providerViewsReader = vi.fn(async () => {
      throw new Error('native model must not read provider credentials');
    });
    setProviderViewsReader(providerViewsReader);
    setXdGatewayModels([{ id: 'gpt-native-hot-path', agents: ['codex'] }]);
    host.registerComposed(
      'session-native-hot-path',
      'thread-native-hot-path',
      'PRODUCT_PROMPT',
    );
    clearSessionProvider('session-native-hot-path');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: 'gpt-native-hot-path',
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-native-hot-path' },
        },
      ));

      expect(decision).toBeNull();
      expect(providerViewsReader).not.toHaveBeenCalled();
    } finally {
      host.unregister('session-native-hot-path');
      clearSessionProvider('session-native-hot-path');
      setProviderViewsReader(async () => []);
      setXdGatewayModels([]);
    }
  });

  it('routes the first collab_spawn request through its parent custom Responses provider', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'collab-spawn-provider',
        name: 'Collab Spawn Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://collab-spawn.invalid/v1',
            models: [{ id: 'collab-spawn-model', name: 'Collab Spawn Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'test-invalid-collab-spawn-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-collab-parent', 'thread-collab-parent', 'PRODUCT_PROMPT');
    setSessionProvider('session-collab-parent', 'collab-spawn-provider');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'collab-spawn-model', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': 'thread-collab-child',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'thread-collab-parent',
          },
        },
      ));

      expect(decision).toEqual({
        upstreamOverride: 'https://collab-spawn.invalid/v1',
        headerOverride: { authorization: 'Bearer test-invalid-collab-spawn-key' },
        headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
      });
      expect(mockState.capturedRegistry?.get('thread-collab-child')).toBe('PRODUCT_PROMPT');
    } finally {
      host.unregister('session-collab-parent');
      clearSessionProvider('session-collab-parent');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('forces a locked third-party model and effort before Provider routing', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'subagent-route-provider',
      name: 'Subagent Route Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://subagent-route.invalid/v1',
          authStrategy: 'api-key-header',
          modelIdRewrite: { stripPrefix: 'route/' },
        },
      },
      models: { codex: [{ id: 'route/model-a', name: 'Model A' }] },
    } as never]);
    setCustomProviderKeyReader(() => 'subagent-route-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gateway-subagent-key');
    host.registerComposed(
      'session-openai-parent',
      'thread-openai-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'subagent-route-provider',
          catalogModel: 'route/model-a',
          reasoningEffort: 'high',
        },
      },
    );
    setSessionProvider('session-openai-parent', 'openai');

    try {
      const requestContext = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'thread-gateway-child',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-openai-parent',
        },
      };
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const forcedRouteTransform = transforms[4];
      if (!forcedRouteTransform) throw new Error('expected locked Subagent route transform');
      mockState.injectionTransform.mockImplementationOnce((body) => {
        expect(mockState.capturedRegistry?.get('thread-gateway-child')).toBe('PRODUCT_PROMPT');
        return body;
      });
      let transformed: unknown = {
        model: 'gpt-5.5',
        reasoning: { effort: 'medium' },
        input: [],
      };
      for (const transform of transforms.slice(0, 7)) {
        const next = transform(transformed, requestContext);
        if (next !== null && next !== undefined) transformed = next;
      }
      expect(transformed).toEqual({
        model: 'route/model-a',
        reasoning: { effort: 'high' },
        input: [],
      });

      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-5.5', input: [] },
        requestContext,
      ));

      expect(decision).toEqual({
        upstreamOverride: 'https://subagent-route.invalid/v1',
        headerOverride: { authorization: 'Bearer subagent-route-key' },
        headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
      });
      expect(mockState.capturedRegistry?.get('thread-gateway-child')).toBe('PRODUCT_PROMPT');

      host.registerComposed(
        'session-openai-parent',
        'thread-openai-parent',
        'PRODUCT_PROMPT',
        {
          subagentRoute: {
            providerId: 'subagent-route-provider',
            catalogModel: 'route/model-a',
            reasoningEffort: null,
          },
        },
      );
      expect(forcedRouteTransform(
        {
          model: 'gpt-5.5',
          reasoning: { effort: 'medium', summary: 'auto' },
          input: [],
        },
        {
          ...requestContext,
          headers: {
            ...requestContext.headers,
            'thread-id': 'thread-default-effort-child',
          },
        },
      )).toEqual({
        model: 'route/model-a',
        reasoning: { summary: 'auto' },
        input: [],
      });

      host.registerChildThread('thread-openai-parent', 'guardian-child-thread');
      expect(forcedRouteTransform(
        { model: 'reviewer-model', reasoning: { effort: 'medium' }, input: [] },
        {
          ...requestContext,
          headers: {
            'thread-id': 'guardian-child-thread',
            'x-openai-subagent': 'guardian',
            'x-codex-parent-thread-id': 'thread-openai-parent',
          },
        },
      )).toBeNull();
      expect(forcedRouteTransform(
        { model: 'reviewer-model', reasoning: { effort: 'medium' }, input: [] },
        {
          ...requestContext,
          headers: {
            'thread-id': 'guardian-child-thread',
            'x-openai-subagent': 'review',
            'x-codex-parent-thread-id': 'thread-openai-parent',
          },
        },
      )).toBeNull();

      const execGuardTransform = transforms[6];
      if (!execGuardTransform) throw new Error('expected locked Subagent exec guard transform');
      const guarded = execGuardTransform({
        model: 'deepseek/deepseek-v4-flash',
        tools: [{
          type: 'custom',
          name: 'exec',
          description: 'Run JavaScript.\n### `multi_agent_v1__spawn_agent`\nNested declaration.',
        }],
      }, {
        ...requestContext,
        headers: { 'thread-id': 'thread-openai-parent' },
      });
      expect(guarded).toMatchObject({
        tools: [{
          type: 'custom',
          name: 'exec',
          description: expect.stringMatching(
            /^IMPORTANT: The tool declarations below are nested APIs[\s\S]*Run JavaScript\./,
          ),
        }],
      });
      expect(execGuardTransform(guarded, {
        ...requestContext,
        headers: { 'thread-id': 'thread-openai-parent' },
      })).toBeNull();
      expect(execGuardTransform({
        tools: [{
          type: 'custom',
          name: 'exec',
          description: '### `multi_agent_v1__spawn_agent`',
        }],
      }, {
        ...requestContext,
        headers: { 'thread-id': 'guardian-child-thread', 'x-openai-subagent': 'guardian' },
      })).toBeNull();
    } finally {
      host.unregister('session-openai-parent');
      clearSessionProvider('session-openai-parent');
      host.setCodexProxyGatewayKeyReader(() => null);
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('routes a smart Subagent by its requested model and records the actual identity', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'smart-subagent-provider',
      name: 'Smart Subagent Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://smart-subagent.invalid/v1',
          authStrategy: 'api-key-header',
        },
      },
      models: { codex: [{ id: 'smart/model-cheap', name: 'Smart Cheap Model', efforts: ['low'] }] },
    } as never]);
    setCustomProviderKeyReader(() => 'smart-subagent-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed(
      'session-smart-parent',
      'thread-smart-parent',
      'PRODUCT_PROMPT',
      {
        smartSubagentRoutes: [{
          providerId: 'smart-subagent-provider',
          catalogModel: 'smart/model-cheap',
        }],
      },
    );
    setSessionProvider('session-smart-parent', 'openai');

    try {
      const ctx = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'thread-smart-child',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-smart-parent',
        },
      };
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const forcedRouteTransform = transforms[4];
      if (!forcedRouteTransform) throw new Error('expected smart Subagent route transform');
      expect(forcedRouteTransform({
        model: 'smart/model-cheap',
        reasoning: { effort: 'low' },
        input: [],
      }, ctx)).toEqual({
        model: 'smart/model-cheap',
        reasoning: { effort: 'low' },
        input: [],
      });
      let observed: unknown = {
        model: 'smart/model-cheap',
        reasoning: { effort: 'low' },
        input: [],
      };
      for (const transform of transforms) {
        const next = transform(observed, ctx);
        if (next !== null && next !== undefined) observed = next;
      }
      expect(host.getObservedCodexSubagentIdentity('thread-smart-child')).toEqual({
        model: 'smart/model-cheap',
        reasoningEffort: 'low',
      });

      expect(forcedRouteTransform({
        model: 'smart/model-cheap',
        input: [],
      }, {
        ...ctx,
        headers: { ...ctx.headers, 'thread-id': 'thread-smart-child-bare' },
      })).toEqual({
        model: 'smart/model-cheap',
        input: [],
      });

      await expect(Promise.resolve(host.createModelRoutingTransform()(
        { model: 'smart/model-cheap', input: [] },
        ctx,
      ))).resolves.toEqual({
        upstreamOverride: 'https://smart-subagent.invalid/v1',
        headerOverride: { authorization: 'Bearer smart-subagent-key' },
        headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
      });
    } finally {
      host.unregister('session-smart-parent');
      clearSessionProvider('session-smart-parent');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('parent level is written into the subagent route', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'smart-subagent-provider',
      name: 'Smart Subagent Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://smart-subagent.invalid/v1',
          authStrategy: 'api-key-header',
        },
      },
      models: { codex: [{ id: 'smart/model-cheap', name: 'Smart Cheap Model', efforts: ['low', 'xhigh'] }] },
    } as never]);
    setCustomProviderKeyReader(() => 'smart-subagent-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43211',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed(
      'session-smart-parent-effort',
      'thread-smart-parent-effort',
      'PRODUCT_PROMPT',
      {
        smartSubagentRoutes: [{
          providerId: 'smart-subagent-provider',
          catalogModel: 'smart/model-cheap',
          reasoningEffort: 'xhigh',
        }],
      },
    );
    setSessionProvider('session-smart-parent-effort', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls.at(-1)?.[0]?.transformRequest ?? [];
      const forcedRouteTransform = transforms[4];
      if (!forcedRouteTransform) throw new Error('expected smart Subagent route transform');
      const headers = {
        'thread-id': 'thread-smart-child-effort',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-smart-parent-effort',
      };
      const ctx = { reqId: 1, method: 'POST', url: '/responses', headers };
      expect(forcedRouteTransform({
        model: 'smart/model-cheap',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [],
      }, ctx)).toEqual({
        model: 'smart/model-cheap',
        reasoning: { effort: 'xhigh', summary: 'auto' },
        input: [],
      });
      const bareCtx = {
        ...ctx,
        headers: { ...headers, 'thread-id': 'thread-smart-child-effort-bare' },
      };
      expect(forcedRouteTransform({
        model: 'smart/model-cheap',
        input: [],
      }, bareCtx)).toEqual({
        model: 'smart/model-cheap',
        reasoning: { effort: 'xhigh' },
        input: [],
      });
      let bare: unknown = { model: 'smart/model-cheap', input: [] };
      for (const transform of transforms) {
        const next = transform(bare, bareCtx);
        if (next !== null && next !== undefined) bare = next;
      }
      expect(host.getObservedCodexSubagentIdentity('thread-smart-child-effort-bare')).toEqual({
        model: 'smart/model-cheap',
        reasoningEffort: 'xhigh',
      });
    } finally {
      host.unregister('session-smart-parent-effort');
      clearSessionProvider('session-smart-parent-effort');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('records the clamped effort, not the parent xhigh the model never runs', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'smart-subagent-provider',
      name: 'Smart Subagent Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://smart-subagent.invalid/v1',
          authStrategy: 'api-key-header',
        },
      },
      models: { codex: [{ id: 'smart/model-limited', name: 'Smart Limited Model', efforts: ['low', 'high'] }] },
    } as never]);
    setCustomProviderKeyReader(() => 'smart-subagent-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43213',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed(
      'session-smart-parent-clamp',
      'thread-smart-parent-clamp',
      'PRODUCT_PROMPT',
      {
        smartSubagentRoutes: [{
          providerId: 'smart-subagent-provider',
          catalogModel: 'smart/model-limited',
          reasoningEffort: 'xhigh',
        }],
      },
    );
    setSessionProvider('session-smart-parent-clamp', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls.at(-1)?.[0]?.transformRequest ?? [];
      const ctx = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'thread-smart-child-clamp',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-smart-parent-clamp',
        },
      };
      let current: unknown = {
        model: 'smart/model-limited',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [],
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      expect(current).toMatchObject({
        model: 'smart/model-limited',
        reasoning: { effort: 'high', summary: 'auto' },
      });
      expect(host.getObservedCodexSubagentIdentity('thread-smart-child-clamp')).toEqual({
        model: 'smart/model-limited',
        reasoningEffort: 'high',
      });
    } finally {
      host.unregister('session-smart-parent-clamp');
      clearSessionProvider('session-smart-parent-clamp');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('keeps Codex-converted effort when the smart child stays on the parent Responses connection', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'openai-api',
      name: 'OpenAI API',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://api.openai.com/v1',
          authStrategy: 'api-key-header',
          supportsImageGeneration: true,
        },
      },
      models: { codex: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }] },
    } as never]);
    setCustomProviderKeyReader(() => 'openai-api-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43212',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed(
      'session-same-connection',
      'thread-same-connection',
      'PRODUCT_PROMPT',
      {
        smartSubagentRoutes: [{
          providerId: 'openai-api',
          catalogModel: 'gpt-6.1-sol',
          reasoningEffort: 'ultra',
        }, {
          providerId: 'other-provider',
          catalogModel: 'other-model',
          reasoningEffort: 'high',
        }],
      },
    );
    setSessionProvider('session-same-connection', 'openai-api');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls.at(-1)?.[0]?.transformRequest ?? [];
      const forcedRouteTransform = transforms[4];
      if (!forcedRouteTransform) throw new Error('expected smart Subagent route transform');
      const headers = {
        'thread-id': 'thread-same-connection-child',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-same-connection',
      };
      expect(forcedRouteTransform({
        model: 'gpt-6.1-sol',
        reasoning: { effort: 'xhigh', summary: 'auto' },
        input: [],
      }, { reqId: 1, method: 'POST', url: '/responses', headers })).toEqual({
        model: 'gpt-6.1-sol',
        reasoning: { effort: 'max', summary: 'auto' },
        input: [],
      });
      expect(forcedRouteTransform({
        model: 'other-model',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [],
      }, {
        reqId: 2,
        method: 'POST',
        url: '/responses',
        headers: { ...headers, 'thread-id': 'thread-other-provider-child' },
      })).toEqual({
        model: 'other-model',
        reasoning: { effort: 'high', summary: 'auto' },
        input: [],
      });
    } finally {
      host.unregister('session-same-connection');
      clearSessionProvider('session-same-connection');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('stamps the parent high onto a same-provider child that spawn_agent picked as low', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'openai-api',
      name: 'OpenAI API',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-responses',
          upstream: 'https://api.openai.com/v1',
          authStrategy: 'api-key-header',
        },
      },
      models: { codex: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high', 'xhigh'] }] },
    } as never]);
    setCustomProviderKeyReader(() => 'openai-api-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43214',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed(
      'session-same-provider-high',
      'thread-same-provider-high',
      'PRODUCT_PROMPT',
      {
        smartSubagentRoutes: [{
          providerId: 'openai-api',
          catalogModel: 'gpt-6.1-sol',
          reasoningEffort: 'high',
        }],
      },
    );
    setSessionProvider('session-same-provider-high', 'openai-api');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls.at(-1)?.[0]?.transformRequest ?? [];
      const ctx = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'thread-same-provider-high-child',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-same-provider-high',
        },
      };
      let current: unknown = {
        model: 'gpt-6.1-sol',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [],
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      expect(current).toMatchObject({
        model: 'gpt-6.1-sol',
        reasoning: { effort: 'high', summary: 'auto' },
      });
      expect(host.getObservedCodexSubagentIdentity('thread-same-provider-high-child')).toEqual({
        model: 'gpt-6.1-sol',
        reasoningEffort: 'high',
      });
    } finally {
      host.unregister('session-same-provider-high');
      clearSessionProvider('session-same-provider-high');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it.each([
    { locked: 'high', native: 'medium', efforts: ['high'], expected: 'high' },
    { locked: 'ultra', native: 'xhigh', efforts: ['high', 'xhigh', 'ultra'], expected: 'ultra' },
    { locked: 'ultra', native: 'xhigh', efforts: ['high', 'xhigh'], expected: 'xhigh' },
    { locked: 'persistent', native: 'disabled', efforts: ['high', 'persistent'], expected: 'disabled' },
    { locked: 'persistent', native: 'high', efforts: ['high', 'persistent'], expected: 'high' },
    { locked: 'persistent', native: 'disabled', efforts: ['high'], expected: 'high' },
  ] as const)('routes locked $locked and native $native to $expected through the Chat local bridge', async ({ locked, native, efforts, expected }) => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'locked-chat-provider',
      name: 'Locked Chat Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'openai-chat',
          upstream: 'https://locked-chat.invalid/v1',
          authStrategy: 'api-key-header',
          modelIdRewrite: { stripPrefix: 'chat/' },
        },
      },
      models: { codex: [{ id: 'chat/model-a', name: 'Chat Model A', efforts }] },
    } as never]);
    setCustomProviderKeyReader(() => 'locked-chat-key');
    host.registerComposed(
      'session-chat-parent',
      'thread-chat-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'locked-chat-provider',
          catalogModel: 'chat/model-a',
          reasoningEffort: locked,
        },
      },
    );
    setSessionProvider('session-chat-parent', 'openai');
    host.setCodexProxyAuthInjection('oauth-bearer');

    const parsedBody = {
      model: 'gpt-5.6-sol',
      reasoning: { effort: native, summary: 'auto' },
      input: [],
    };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'thread-chat-child',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-chat-parent',
      },
    };

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(parsedBody, ctx));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      if (!decision?.localHandler) throw new Error('expected Chat bridge local handler');

      const res = {} as never;
      await decision.localHandler({
        rawBody: Buffer.from(JSON.stringify(parsedBody)),
        parsedBody,
        ctx,
        res,
      });
      const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
        | { handle: ReturnType<typeof vi.fn> }
        | undefined;
      expect(bridge?.handle).toHaveBeenCalledWith({
        parsedBody: {
          ...parsedBody,
          model: 'chat/model-a',
          reasoning: { effort: expected, summary: 'auto' },
          instructions: 'PRODUCT_PROMPT',
        },
        requestHeaders: ctx.headers,
        res,
      });
    } finally {
      host.unregister('session-chat-parent');
      clearSessionProvider('session-chat-parent');
      host.clearCodexProxyAuthInjection();
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('clears an inherited effort for a default-effort Subagent through the Anthropic local bridge', async () => {
    const host = await freshCodexProxyHost();
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([{
      id: 'locked-anthropic-provider',
      name: 'Locked Anthropic Provider',
      source: 'user',
      agents: ['codex'],
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          wireProtocol: 'anthropic-messages',
          upstream: 'https://locked-anthropic.invalid',
          authStrategy: 'api-key-header',
          modelIdRewrite: { stripPrefix: 'anthropic/' },
        },
      },
      models: { codex: [{ id: 'anthropic/model-a', name: 'Anthropic Model A' }] },
    } as never]);
    setCustomProviderKeyReader(() => 'locked-anthropic-key');
    host.registerComposed(
      'session-anthropic-parent',
      'thread-anthropic-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'locked-anthropic-provider',
          catalogModel: 'anthropic/model-a',
          reasoningEffort: null,
        },
      },
    );
    setSessionProvider('session-anthropic-parent', 'openai');
    host.setCodexProxyAuthInjection('oauth-bearer');

    const parsedBody = {
      model: 'gpt-5.6-sol',
      reasoning: { effort: 'medium', summary: 'auto' },
      input: [],
    };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'thread-anthropic-child',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-anthropic-parent',
      },
    };

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(parsedBody, ctx));
      expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
      if (!decision?.localHandler) throw new Error('expected Anthropic bridge local handler');

      const res = {} as never;
      await decision.localHandler({
        rawBody: Buffer.from(JSON.stringify(parsedBody)),
        parsedBody,
        ctx,
        res,
      });
      const bridge = mockState.createResponsesAnthropicHandler.mock.results.at(-1)?.value as
        | { handle: ReturnType<typeof vi.fn> }
        | undefined;
      expect(bridge?.handle).toHaveBeenCalledWith({
        parsedBody: {
          ...parsedBody,
          model: 'anthropic/model-a',
          reasoning: { summary: 'auto' },
          instructions: 'PRODUCT_PROMPT',
        },
        ctx,
        res,
      });
    } finally {
      host.unregister('session-anthropic-parent');
      clearSessionProvider('session-anthropic-parent');
      host.clearCodexProxyAuthInjection();
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('routes a child by the locked model even when the inherited request model differs', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const requestModel = 'gpt-5.6-sol';
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gateway-subagent-key');
    host.registerComposed(
      'session-openai-parent',
      'thread-openai-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'xd',
          catalogModel: 'codex/gpt-5.6-terra',
          reasoningEffort: null,
        },
      },
    );
    setSessionProvider('session-openai-parent', 'openai');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: requestModel, input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': `thread-${requestModel}`,
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'thread-openai-parent',
          },
        },
      ));

      expect(decision).toEqual({ headerOverride: { authorization: 'Bearer gateway-subagent-key' } });
    } finally {
      host.unregister('session-openai-parent');
      clearSessionProvider('session-openai-parent');
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('fails closed when a passthrough subagent Provider does not match the app-server credential', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed(
      'session-gateway-parent',
      'thread-gateway-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'openai',
          catalogModel: 'gpt-5.6-terra',
          reasoningEffort: null,
        },
      },
    );
    setSessionProvider('session-gateway-parent', 'xd');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-5.6-terra', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': 'thread-openai-child',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'thread-gateway-parent',
          },
        },
      ));

      expect(decision).toEqual({ localHandler: expect.any(Function) });
    } finally {
      host.unregister('session-gateway-parent');
      clearSessionProvider('session-gateway-parent');
    }
  });

  it('fails closed when a collab_spawn request cannot resolve its parent route', async () => {
    const host = await freshCodexProxyHost();
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'thread-collab-orphan',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-collab-missing-parent',
      },
    };

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      { model: 'collab-spawn-model', input: [] },
      ctx,
    ));

    expect(decision).toEqual({ localHandler: expect.any(Function) });
    if (!decision?.localHandler) throw new Error('missing unresolved collab_spawn route handler');

    const writeHead = vi.fn();
    const end = vi.fn();
    await decision.localHandler({
      rawBody: Buffer.alloc(0),
      parsedBody: { model: 'collab-spawn-model', input: [] },
      ctx,
      res: { writeHead, end } as never,
    });

    expect(writeHead).toHaveBeenCalledWith(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    expect(JSON.parse(String(end.mock.calls[0]?.[0]))).toEqual({
      error: {
        type: 'server_error',
        code: 'cindy_codex_parent_route_unavailable',
        message: 'Cindy could not resolve the parent Provider route for this spawned Codex agent.',
      },
    });
    expect(mockState.capturedRegistry?.get('thread-collab-orphan')).toBeUndefined();
  });

  it('does not use a matching x-client-request-id as a collab_spawn child identity', async () => {
    const host = await freshCodexProxyHost();
    host.registerComposed('session-collab-parent', 'thread-collab-parent', 'PARENT_PROMPT');
    host.registerComposed('session-request-owner', 'request-collab-child', 'OWNER_PROMPT');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'collab-spawn-model', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'x-client-request-id': 'request-collab-child',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'thread-collab-parent',
          },
        },
      ));

      expect(decision).toEqual({ localHandler: expect.any(Function) });
      expect(host.registerChildThread('thread-collab-parent', 'request-collab-child')).toBe(false);
    } finally {
      host.unregister('session-collab-parent');
      host.unregister('session-request-owner');
    }
  });

  it('keeps an already-owned collab_spawn child on its existing session route', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'collab-parent-provider',
        name: 'Collab Parent Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://collab-parent.invalid/v1',
            models: [{ id: 'shared-collab-model', name: 'Shared Collab Model' }],
          },
        },
      }),
      buildUserProvider({
        id: 'collab-owner-provider',
        name: 'Collab Owner Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://collab-owner.invalid/v1',
            models: [{ id: 'shared-collab-model', name: 'Shared Collab Model' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader((providerId) => `test-invalid-${providerId}-key`);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-collab-parent', 'thread-collab-parent', 'PARENT_PROMPT');
    host.registerComposed('session-collab-owner', 'thread-collab-owned', 'OWNER_PROMPT');
    setSessionProvider('session-collab-parent', 'collab-parent-provider');
    setSessionProvider('session-collab-owner', 'collab-owner-provider');
    host.setCodexProxyAuthInjection('env-key');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'shared-collab-model', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': 'thread-collab-owned',
            'x-openai-subagent': 'collab_spawn',
            'x-codex-parent-thread-id': 'thread-collab-parent',
          },
        },
      ));

      expect(decision).toEqual({
        upstreamOverride: 'https://collab-owner.invalid/v1',
        headerOverride: { authorization: 'Bearer test-invalid-collab-owner-provider-key' },
        headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
      });
      expect(mockState.capturedRegistry?.get('thread-collab-owned')).toBe('OWNER_PROMPT');
    } finally {
      host.unregister('session-collab-parent');
      host.unregister('session-collab-owner');
      clearSessionProvider('session-collab-parent');
      clearSessionProvider('session-collab-owner');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  const rejectedLazyInheritanceRequests: Array<{
    name: string;
    childThreadId: string;
    headers: Readonly<Record<string, string>>;
  }> = [
    {
      name: 'non-spawn request',
      childThreadId: 'thread-review-child',
      headers: {
        'thread-id': 'thread-review-child',
        'x-openai-subagent': 'review',
        'x-codex-parent-thread-id': 'thread-collab-parent',
      },
    },
    {
      name: 'request id without a thread id',
      childThreadId: 'request-collab-child',
      headers: {
        'x-client-request-id': 'request-collab-child',
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': 'thread-collab-parent',
      },
    },
  ];

  it.each(rejectedLazyInheritanceRequests)(
    'does not lazily inherit the parent for a $name',
    async ({ childThreadId, headers }) => {
      const host = await freshCodexProxyHost();
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      host.registerComposed('session-collab-parent', 'thread-collab-parent', 'PARENT_PROMPT');

      try {
        await Promise.resolve(host.createModelRoutingTransform()(
          { model: 'gpt-5.6', input: [] },
          { reqId: 1, method: 'POST', url: '/responses', headers },
        ));

        expect(mockState.capturedRegistry?.get(childThreadId)).toBeUndefined();
      } finally {
        host.unregister('session-collab-parent');
      }
    },
  );

  it('does not register a Guardian request as a prompt-inheriting child thread', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-guardian-parent', 'thread-guardian-parent', 'PRODUCT_PROMPT');

    try {
      await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'codex-auto-review', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: {
            'thread-id': 'thread-guardian-child',
            'x-openai-subagent': 'guardian',
            'x-codex-parent-thread-id': 'thread-guardian-parent',
          },
        },
      ));

      expect(mockState.capturedRegistry?.get('thread-guardian-child')).toBeUndefined();
    } finally {
      host.unregister('session-guardian-parent');
    }
  });

  it('does not overwrite a child thread that is already owned by another session', async () => {
    const host = await freshCodexProxyHost();
    host.registerComposed('session-parent', 'thread-parent', 'PARENT_PROMPT');
    host.registerComposed('session-owner', 'thread-owned', 'OWNER_PROMPT');

    expect(host.registerChildThread('thread-parent', 'thread-owned')).toBe(false);

    host.unregister('session-parent');
    expect(host.registerChildThread('thread-owned', 'thread-owned-child')).toBe(true);

    host.unregister('session-owner');
  });

  it('does not create a hidden XD bridge for a Claude-only model without a gateway key', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{
      id: 'claude-bridge',
      name: 'Claude Bridge',
      contextWindow: 200_000,
      agents: ['claude-code'],
      perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
    }]);
    host.setCodexProxyGatewayKeyReader(() => null);
    host.registerComposed('session-xd-no-key', 'thread-xd-no-key', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-no-key', 'xd');
    host.setCodexProxyAuthInjection('env-key');

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      {
        model: 'claude-bridge',
        input: [{ role: 'user', content: 'hello' }],
      },
      {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-no-key' },
      },
    ));

    expect(decision).toBeNull();
    expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();

    clearSessionProvider('session-xd-no-key');
    setXdGatewayModels([]);
  });

  it('refuses a pinned Claude subscription locally even with no credentials at all', async () => {
    const host = await freshCodexProxyHost();
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setProviderOAuthTokenReader(() => null);
    host.registerComposed(
      'session-anthropic-no-auth',
      'thread-anthropic-no-auth',
      'PRODUCT_PROMPT',
    );
    setSessionProvider('session-anthropic-no-auth', 'anthropic');

    const decision = await Promise.resolve(host.createModelRoutingTransform()(
      {
        model: 'claude-opus-5',
        input: [{ role: 'user', content: 'hello' }],
      },
      {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-anthropic-no-auth' },
      },
    ));

    expect((await runLocalRefusal(decision)).status).toBe(403);
    expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();

    clearSessionProvider('session-anthropic-no-auth');
  });

  it('never routes an implicit Claude-only model through the Claude subscription', async () => {
    const host = await freshCodexProxyHost();
    const {
      getActiveCatalog,
      setAnthropicDiscoveredModels,
      setXdGatewayModels,
    } = await import('../active-catalog.js');
    const {
      setProviderOAuthTokenReader,
      setProviderViewsReader,
    } = await import('../provider-route.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    setAnthropicDiscoveredModels([{
      id: 'claude-implicit-anthropic',
      name: 'Implicit Anthropic',
      group: 'anthropic',
      contextWindow: 200_000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      status: 'active',
    }]);
    setXdGatewayModels([]);
    setProviderViewsReader(async () => getActiveCatalog().providers.map((provider) => ({
      ...provider,
      connected: provider.id === 'anthropic',
    })));
    setProviderOAuthTokenReader((providerId, agent) => (
      providerId === 'anthropic' && agent === 'codex'
        ? 'claude-subscription-token'
        : null
    ));
    host.registerComposed(
      'session-implicit-anthropic',
      'thread-implicit-anthropic',
      'PRODUCT_PROMPT',
    );
    clearSessionProvider('session-implicit-anthropic');
    host.setCodexProxyAuthInjection('oauth-bearer');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: 'claude-implicit-anthropic',
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-implicit-anthropic' },
        },
      ));

      expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();
      expect(decision).not.toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    } finally {
      host.unregister('session-implicit-anthropic');
      clearSessionProvider('session-implicit-anthropic');
      setProviderOAuthTokenReader(() => null);
      setProviderViewsReader(async () => []);
      setAnthropicDiscoveredModels([]);
    }
  });

  it('does not fall back to the Claude subscription when XD advertises the model without credentials', async () => {
    const host = await freshCodexProxyHost();
    const {
      getActiveCatalog,
      setAnthropicDiscoveredModels,
      setXdGatewayModels,
    } = await import('../active-catalog.js');
    const {
      setProviderOAuthTokenReader,
      setProviderViewsReader,
    } = await import('../provider-route.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    const model: import('@cindy/model-providers').CatalogModel = {
      id: 'claude-connected-anthropic',
      name: 'Connected Anthropic',
      group: 'anthropic',
      contextWindow: 200_000,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      status: 'active',
    };
    setAnthropicDiscoveredModels([model]);
    setXdGatewayModels([{ id: model.id, agents: ['claude-code'] }]);
    setProviderViewsReader(async () => getActiveCatalog().providers.map((provider) => ({
      ...provider,
      connected: provider.id === 'anthropic',
    })));
    setProviderOAuthTokenReader((providerId, agent) => (
      providerId === 'anthropic' && agent === 'codex'
        ? 'claude-subscription-token'
        : null
    ));
    host.registerComposed(
      'session-connected-anthropic',
      'thread-connected-anthropic',
      'PRODUCT_PROMPT',
    );
    clearSessionProvider('session-connected-anthropic');
    host.setCodexProxyGatewayKeyReader(() => null);
    host.setCodexProxyAuthInjection('oauth-bearer');

    try {
      const decision = await Promise.resolve(host.createModelRoutingTransform()(
        {
          model: model.id,
          input: [{ role: 'user', content: 'hello' }],
        },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-connected-anthropic' },
        },
      ));

      expect(mockState.createResponsesAnthropicHandler).not.toHaveBeenCalled();
      expect(decision).not.toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    } finally {
      host.unregister('session-connected-anthropic');
      clearSessionProvider('session-connected-anthropic');
      setProviderOAuthTokenReader(() => null);
      setProviderViewsReader(async () => []);
      setAnthropicDiscoveredModels([]);
      setXdGatewayModels([]);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });
});

describe('createModelRoutingTransform —— session-less 控制面请求(桶③)', () => {
  const CHATGPT = 'https://chatgpt.com/backend-api/codex';

  afterEach(async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    host.clearCodexProxyAuthInjection();
    host.setCodexProxyGatewayKeyReader(() => null);
  });

  it('oauth-bearer + 无 session + 无 model(GET /models)→ override 到 ChatGPT 订阅后端', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    host.setCodexProxyAuthInjection('oauth-bearer');
    const transform = host.createModelRoutingTransform();
    expect(transform(undefined, { reqId: 1, method: 'GET', url: '/models?client_version=0.135.0', headers: {} }))
      .toEqual({ upstreamOverride: CHATGPT });
  });

  it('冻结 control-plane auth 形态后不受 session host 的全局模式改写', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    host.setCodexProxyAuthInjection('provider-oauth');
    const transform = host.createModelRoutingTransform('oauth-bearer');

    host.setCodexProxyAuthInjection('provider-oauth');
    expect(transform(undefined, {
      reqId: 1,
      method: 'GET',
      url: '/models',
      headers: {},
    })).toEqual({ upstreamOverride: CHATGPT });
  });

  it('env-key + 无 session + 无 model(GET /models)→ null(留默认网关, sk- key 本就有效)', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    host.setCodexProxyAuthInjection('env-key');
    const transform = host.createModelRoutingTransform();
    expect(transform(undefined, { reqId: 1, method: 'GET', url: '/models', headers: {} })).toBeNull();
  });

  it('provider-oauth + 无 session + 无 model(GET /models)→ 路由到 provider OAuth 上游', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    setProviderOAuthTokenReader((providerId, agent) =>
      providerId === 'xai' && agent === 'codex' ? 'xai-live-token' : null,
    );
    host.setCodexProxyAuthInjection('provider-oauth');
    const transform = host.createModelRoutingTransform();

    await expect(Promise.resolve(
      transform(undefined, { reqId: 1, method: 'GET', url: '/models', headers: {} }),
    )).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-live-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });

    setProviderOAuthTokenReader(() => null);
  });

  it('无 session 但带 model 的请求不落桶③ —— 仍走 decideCodexRoute(防误伤真实 /responses)', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gw');
    const transform = host.createModelRoutingTransform();
    expect(transform({ model: 'codex/gpt-5.5', input: [] }, { reqId: 1, method: 'POST', url: '/responses', headers: {} }))
      .toEqual({ headerOverride: { authorization: 'Bearer gw' } });
  });

  it('env-key host + xAI session still routes through provider OAuth instead of falling back to gateway', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    host.registerComposed('session-xai-route', 'thread-xai-route', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-route', 'xai');
    setProviderOAuthTokenReader((providerId) => (providerId === 'xai' ? 'xai-token' : null));
    host.setCodexProxyAuthInjection('env-key');
    const transform = host.createModelRoutingTransform();

    await expect(Promise.resolve(transform(
      { model: 'xai/grok-4.3', input: [] },
      { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-xai-route' } },
    ))).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });

    clearSessionProvider('session-xai-route');
    setProviderOAuthTokenReader(() => null);
  });

  it('implicit xAI model routes through provider OAuth even when sessionProvider is empty', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    host.registerComposed('session-xai-implicit-route', 'thread-xai-implicit-route', 'PRODUCT_PROMPT');
    clearSessionProvider('session-xai-implicit-route');
    setProviderOAuthTokenReader((providerId) => (providerId === 'xai' ? 'xai-token' : null));
    host.setCodexProxyAuthInjection('env-key');
    const transform = host.createModelRoutingTransform();

    await expect(Promise.resolve(transform(
      { model: 'xai/grok-4.3', input: [] },
      { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-xai-implicit-route' } },
    ))).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-token' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });

    setProviderOAuthTokenReader(() => null);
  });

  it('provider-oauth spawn + xAI session + 非 xai/ 模型 → 换网关 key 的可用默认路由 (#890 review 第二轮)', async () => {
    const host = await import('../codex-proxy-host.desktop.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.registerComposed('session-xai-fallback', 'thread-xai-fallback', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-fallback', 'xai');
    host.setCodexProxyAuthInjection('provider-oauth');
    host.setCodexProxyGatewayKeyReader(() => 'gw-key');
    const transform = host.createModelRoutingTransform();

    expect(transform(
      { model: 'gpt-5.5', input: [] },
      { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-xai-fallback' } },
    )).toEqual({ headerOverride: { authorization: 'Bearer gw-key' } });

    host.setCodexProxyGatewayKeyReader(() => null);
    expect(transform(
      { model: 'gpt-5.5', input: [] },
      { reqId: 2, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-xai-fallback' } },
    )).toBeNull();

    clearSessionProvider('session-xai-fallback');
    host.setCodexProxyGatewayKeyReader(() => null);
  });
});

describe('codex proxy auth injection state', () => {
  it('exposes the spawn-time auth injection mode', async () => {
    const host = await freshCodexProxyHost();

    expect(host.getCodexProxyAuthInjectionState()).toBeNull();
    expect(host.getCodexProxyAuthInjection()).toBe('env-key');
    host.setCodexProxyAuthInjection('oauth-bearer');
    expect(host.getCodexProxyAuthInjectionState()).toBe('oauth-bearer');
    expect(host.getCodexProxyAuthInjection()).toBe('oauth-bearer');
    host.setCodexProxyAuthInjection('env-key');
    expect(host.getCodexProxyAuthInjectionState()).toBe('env-key');
    expect(host.getCodexProxyAuthInjection()).toBe('env-key');
    host.setCodexProxyAuthInjection('provider-oauth');
    expect(host.getCodexProxyAuthInjectionState()).toBe('provider-oauth');
    expect(host.getCodexProxyAuthInjection()).toBe('provider-oauth');
    host.clearCodexProxyAuthInjection();
    expect(host.getCodexProxyAuthInjectionState()).toBeNull();
    expect(host.getCodexProxyAuthInjection()).toBe('env-key');
  });
});

describe('codex proxy host', () => {
  let tempDir = '';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proxy-host-'));
    mockState.logDir = tempDir;
    delete process.env.XDT_CODEX_PROXY_DUMP_TRANSFORMED_BODY;
    mockState.logger.trace.mockClear();
    mockState.logger.debug.mockClear();
    mockState.logger.info.mockClear();
    mockState.logger.warn.mockClear();
    mockState.logger.error.mockClear();
    mockState.recordXaiRateLimitSnapshot.mockClear();
  });

  afterEach(() => {
    delete process.env.XDT_CODEX_PROXY_DUMP_TRANSFORMED_BODY;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns loopback root endpoint when proxy is ready (proxy 按 model 拼上游 path)', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });

    await host.ensureCodexProxyReady();

    expect(host.getCodexProxyEndpoint()).toBe('http://127.0.0.1:43210');
    expect(mockState.createAnthropicCompatProxy).toHaveBeenCalledWith(
      expect.objectContaining({
        upstream: expect.any(Function),
        transformRequest: [
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function), expect.any(Function), expect.any(Function),
          expect.any(Function),
          expect.any(Function),
          expect.any(Function),
          expect.any(Function),
          expect.any(Function),
        ],
        transformResponse: expect.any(Function),
        routingTransform: expect.any(Function),
        retryProvenWebSocketUpgrades: true,
        recoveryRules: expect.arrayContaining([
          expect.objectContaining({ id: 'encrypted_content' }),
          expect.objectContaining({ id: 'image_generation_id' }),
          expect.objectContaining({ id: 'responses_item_id_prefix' }),
          expect.objectContaining({ id: 'responses_item_id_length' }),
          expect.objectContaining({ id: 'responses_reasoning_content' }),
          expect.objectContaining({ id: 'responses_tool_audio', applyOnUnmatchedRetry: false, allowExtraRules: false }),
          expect.objectContaining({ id: 'empty_responses_assistant_message', statusCodes: [400, 422, 500], boundedErrorBody: true, applyOnUnmatchedRetry: false, allowExtraRules: false }),
          expect.objectContaining({ id: 'duplicate_responses_tool_call', allowExtraRules: false }),
          expect.objectContaining({ id: 'xai_model_input' }),
          expect.objectContaining({ id: 'bedrock_unsupported_web_search', applyOnUnmatchedRetry: false, allowExtraRules: false }),
          expect.objectContaining({ id: 'empty_responses_assistant_opaque_500', statusCodes: [500], boundedErrorBody: true, applyOnUnmatchedRetry: false, allowExtraRules: false }),
        ]),
      }),
    );
    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      upstream: () => string;
      transformRequest: Array<{
        errorMode?: 'reject-request';
        onRequestSettled?: (requestId: number) => void;
      }>;
    };
    expect(proxyOpts.upstream()).toBe(`${XD_GATEWAY_BASE_URL}/v1`);
    const requestScopedTransforms = proxyOpts.transformRequest.filter(
      (transform) => transform.onRequestSettled,
    );
    expect(requestScopedTransforms).toHaveLength(3);
    expect(requestScopedTransforms[0]?.errorMode).toBe('reject-request');
    const strip = mockState.createAnthropicCompatProxy.mock.calls[0][0].transformRequest.at(-4);
    const body = { model: 'gpt-5', input: [] };
    strip(body, { url: '/responses' });
    expect(mockState.stripNonAnthropicFields).toHaveBeenCalledWith(body, { url: '/responses' });
  });

  it('configures the shared Codex HTTP fallback ceiling at 42 MiB', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    expect(mockState.createAnthropicCompatProxy.mock.calls[0][0].maxRequestBodyBytes).toBe(42 * 1024 * 1024);
  });

  it('rejects a text-only Codex history between 32 and 42 MiB before upstream dispatch', async () => {
    const host = await freshCodexProxyHost();
    const realRecovery = await vi.importActual<typeof import('../oversized-attachment-recovery.js')>('../oversized-attachment-recovery.js');
    mockState.requestSizeControllerFactory = realRecovery.createRequestSizeController;
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    let upstreamRequests = 0;
    const upstream = createServer(async (req, res) => {
      upstreamRequests++;
      for await (const chunk of req) void chunk;
      res.end('{}');
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({ ...opts, upstream: upstreamUrl, resolveOutboundProxy: () => null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }));
    try {
      await host.ensureCodexProxyReady();
      const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value as { url: string };
      expect(mockState.createAnthropicCompatProxy.mock.calls[0][0].maxRequestBodyBytes).toBe(42 * 1024 * 1024);
      const prefix = '{"model":"gpt-5","input":"';
      const raw = Buffer.from(prefix + 'x'.repeat(33 * 1024 * 1024 - prefix.length - 2) + '"}');
      expect(raw.length).toBe(33 * 1024 * 1024);
      const response = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ error: { type: 'request_too_large', message: 'Request text exceeds the local 32 MiB request budget after image recovery.' } });
      expect(upstreamRequests).toBe(0);
      vi.stubEnv('XDT_REQUEST_SIZE_CONTROL_DISABLE', '1');
      const disabled = await fetch(`${proxy.url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
      expect(disabled.status).toBe(200); await disabled.text();
      expect(upstreamRequests).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      await host.disposeCodexProxy(); mockState.requestSizeControllerFactory = undefined;
      upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('pairs colliding tool IDs across resumed OpenAI requests and preserves the source history (#11867)', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
    await host.ensureCodexProxyReady();
    const config = mockState.createAnthropicCompatProxy.mock.calls[0][0];
    const transform = config.transformRequest.at(-1);
    const ctx = { url: '/v1/responses', upstreamBase: 'https://api.openai.com/v1', headers: {}, method: 'POST' };
    const long = 'x'.repeat(85) + '1';
    const other = 'x'.repeat(85) + '2';
    const call = (call_id: string) => ({ type: 'function_call', call_id, name: 'probe', arguments: '{}' });
    const result = (call_id: string) => ({ type: 'function_call_output', call_id, output: call_id });
    const reserved = transform({ input: [call(long)] }, ctx).input[0].call_id;
    const boundary = 'y'.repeat(64);
    const history = [call(long), call(other), result(other), result(long), call(reserved), result(reserved), call(boundary), result(boundary)];
    const snapshot = structuredClone(history);
    const project = (input: unknown[]) => transform({ input }, ctx).input;
    const projected = project(history);
    const ids = projected.map((item: { call_id: string }) => item.call_id);
    expect(new Set(ids).size).toBe(4);
    expect(ids.every((id: string) => id.length <= 64)).toBe(true);
    expect(ids).toEqual([ids[0], ids[1], ids[1], ids[0], reserved, reserved, boundary, boundary]);
    expect(projected[3].output).toBe(long);
    expect(project([...history, { role: 'user', content: 'Continue.' }]).slice(0, history.length)).toEqual(projected);
    expect(history).toEqual(snapshot);
    expect(transform({ input: projected }, ctx)).toBeNull();
    expect(transform({ input: history }, { ...ctx, upstreamBase: 'https://api.openai.com.example/v1' })).toBeNull();
    expect(transform({ input: history }, { ...ctx, url: '/v1/responses/compact' }).input).toEqual(projected);
    const rule = config.recoveryRules.find((r: { id: string }) => r.id === 'responses_call_id_length');
    const error = "Invalid 'input[45].call_id': string too long. Expected a string with maximum length 64, but got a string with length 86 instead.";
    expect(rule.matches(error)).toBe(true);
    expect(rule.matches(error.replace('call_id', 'id'))).toBe(false);
    expect(rule.matches(error.replace('length 64', 'length 32'))).toBe(false);
    expect(JSON.parse(rule.strip(Buffer.from(JSON.stringify({ input: history }))).toString()).input).toEqual(projected);
  });

  it.each([
    ['/responses', false],
    ['/_cindy/custom-provider/0123456789abcdefabcd/responses', false],
    ['/responses', true],
  ] as const)(
    'recovers local IDs in one retry and remembers the limit for the next turn (%s, selected interface=%s, #11867)', async (requestPath, selectedInterface) => {
      const host = await freshCodexProxyHost();
      const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const long = 'x'.repeat(86);
      const history = { model: 'custom-model', input: [
        { type: 'function_call', id: 'fc_' + long, call_id: long, name: 'probe', arguments: '{}' },
        { type: 'function_call_output', call_id: long, output: 'ok' },
        { type: 'reasoning', encrypted_content: 'valid-encrypted-content' },
        { type: 'item_reference', id: 'msg_' + long },
      ] };
      const received: typeof history[] = [];
      const upstream = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw) as typeof history;
        received.push(body);
        const item = body.input[0];
        const invalid = item.call_id!.length > 64 ? 'call_id' : item.id!.length > 64 ? 'id' : null;
        res.writeHead(invalid ? 400 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(invalid ? { error: { message: `Invalid 'input[0].${invalid}': string too long. Expected a string with maximum length 64.` } } : {}));
      });
      await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
      const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
      const { setActiveCatalog } = await import('../active-catalog.js');
      const { setCustomProviderKeyReader } = await import('../provider-route.js');
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      if (selectedInterface) {
        const route = { baseUrl: upstreamBase, wireProtocol: 'openai-responses' as const };
        const provider = buildUserProvider({ id: 'cprov-test-interface', name: 'Synthetic provider', runtimes: {
          codex: { ...route, models: [{ id: history.model, name: 'Selected model' }] },
        } });
        provider.models.codex![0]!.selectedInterface = {
          profileId: 'synthetic-interface', providerId: provider.id, revision: '1', api: 'openai-responses',
          wireModelId: 'actual-wire-model', route, defaults: {}, compatibility: [], preferred: true,
        };
        setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider], modelRegistry: undefined });
        setCustomProviderKeyReader(() => 'synthetic-key');
        for (const threadId of ['oversized-call-thread', 'another-thread']) {
          host.registerComposed(threadId, threadId, 'fixture');
          setSessionProvider(threadId, provider.id);
        }
      }
      mockState.realStripTransforms = true;
      mockState.createAnthropicCompatProxy.mockImplementationOnce((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
        actual.createAnthropicCompatProxy({
          upstream: upstreamBase,
          resolveOutboundProxy: () => null,
          transformRequest: opts.transformRequest,
          ...(selectedInterface ? { routingTransform: opts.routingTransform } : {}),
          recoveryRules: [
            ...(opts.recoveryRules ?? []),
            actual.createEncryptedContentRecoveryRule({ enabled: () => true }),
          ],
        }));
      try {
        await host.ensureCodexProxyReady();
        const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value as { url: string };
        const post = async (threadId: string) => {
          const response = await fetch(`${proxy.url}${requestPath}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'thread-id': threadId },
            body: JSON.stringify(history),
          });
          await response.text();
          expect(response.status).toBe(200);
        };
        await post('oversized-call-thread');
        expect(received).toHaveLength(2);
        expect(received[0].input[0].call_id).toBe(long);
        expect(received[1].input[0].id!.length).toBeLessThanOrEqual(64);
        expect(received[1].input[0].call_id).toBe(received[1].input[1].call_id);
        expect(received[1].input.slice(2)).toEqual(history.input.slice(2));
        await post('oversized-call-thread');
        expect(received[2].input).toEqual(received[1].input);
        expect(received).toHaveLength(3);
        await post('another-thread');
        expect(received).toHaveLength(5);
        expect(received[3].input[0].call_id).toBe(long);
        if (selectedInterface) expect(received.map(body => body.model)).toEqual(Array(5).fill('actual-wire-model'));
      } finally {
        if (selectedInterface) {
          for (const threadId of ['oversized-call-thread', 'another-thread']) {
            host.unregister(threadId);
            clearSessionProvider(threadId);
          }
          setCustomProviderKeyReader(() => null);
          setActiveCatalog(BUNDLED_CATALOG);
        }
        await host.disposeCodexProxy();
        mockState.realStripTransforms = false;
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
      }
    });

  it('retries unknown tool item IDs and pre-cleans only the recovered thread and model', async () => {
    const host = await freshCodexProxyHost(true);
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const model = 'gpt-6-astra';
    const cleaned = [
      { type: 'custom_tool_call', call_id: 'call_test', name: 'inspect', input: 'status' },
      { type: 'custom_tool_call_output', call_id: 'call_test', output: 'ok' },
    ];
    const input = cleaned.map((item, index) => ({ ...item, id: `provider_fc_${index}` }));
    const received: unknown[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push(body.input);
      const reject = body.model === model && body.input[0].id !== undefined;
      res.writeHead(reject ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reject ? { error: {
        message: "Invalid 'input[0].id': 'provider_fc_0'. Expected an ID that begins with 'ctc'.",
      } } : { output: [] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementationOnce((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        upstream: upstreamUrl,
        resolveOutboundProxy: () => null,
        transformRequest: opts.transformRequest,
        recoveryRules: opts.recoveryRules,
      }),
    );
    try {
      await host.ensureCodexProxyReady();
      const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value as { url: string };
      const post = async (threadId: string, requestModel = model) => {
        const response = await fetch(`${proxy.url}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': threadId },
          body: JSON.stringify({ model: requestModel, input }),
        });
        await response.text();
        expect(response.status).toBe(200);
      };
      await post('prefix-thread');
      expect(received).toEqual([input, cleaned]);
      await post('prefix-thread');
      await post('prefix-thread', 'third-party-model');
      await post('other-thread');
      expect(received).toEqual([input, cleaned, cleaned, input, input, cleaned]);
    } finally {
      await host.disposeCodexProxy();
      mockState.realStripTransforms = false;
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('learns a terminal call_id rejection after the sole attachment retry (#11867)', async () => {
    const host = await freshCodexProxyHost(true);
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const attempts: Array<{ image: boolean; callId: string }> = [];
    const long = 'x'.repeat(86);
    const error = { error: { message: "Invalid 'input[0].call_id': maximum length 64." } };
    const oversizedError = JSON.stringify(error) + ' '.repeat(20 * 1024);
    let finishStream: (() => void) | undefined;
    const upstream = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const callId = JSON.parse(raw).input[0].call_id as string;
      const image = raw.includes('data:image/png;base64,');
      attempts.push({ image, callId });
      const status = image ? 413 : callId.length > 64 ? 400 : 200;
      if (status === 400 && req.headers['x-test-slow-error']) {
        finishStream = () => res.end(oversizedError.slice(8));
        res.writeHead(status, { 'content-type': 'application/json' });
        res.write(oversizedError.slice(0, 8));
        return;
      }
      if (status === 400) {
        res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(gzipSync(JSON.stringify(error)));
        return;
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementationOnce((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        upstream: upstreamBase,
        resolveOutboundProxy: () => null,
        transformRequest: opts.transformRequest,
        oversizedRequestRecovery: opts.oversizedRequestRecovery,
        recoveryRules: opts.recoveryRules,
        responseObserver: opts.responseObserver,
      }));
    try {
      await host.ensureCodexProxyReady();
      const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value as { url: string };
      const history = { model: 'custom-model', input: [
        { type: 'function_call', call_id: long, name: 'probe', arguments: '{}' },
        { type: 'function_call_output', call_id: long, output: 'ok' },
        { type: 'message', role: 'user', content: [{
          type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(8000, 2).toString('base64')}`,
        }] },
      ] };
      const post = (threadId: string, slow = false) => fetch(`${proxy.url}/responses`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': threadId,
          ...(slow ? { 'x-test-slow-error': '1' } : {}) },
        body: JSON.stringify(history),
        ...(slow ? { signal: AbortSignal.timeout(2000) } : {}),
      });
      const rejected = await post('limited-thread');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toEqual(error);
      expect(attempts).toEqual([{ image: true, callId: long }, { image: false, callId: long }]);

      const next = await post('limited-thread');
      expect(next.status).toBe(200);
      await next.text();
      const shortId = attempts[2]!.callId;
      expect(shortId.length).toBeLessThanOrEqual(64);
      expect(attempts.slice(2)).toEqual([{ image: true, callId: shortId }, { image: false, callId: shortId }]);

      const unrelated = await post('different-thread');
      expect(unrelated.status).toBe(400);
      expect(await unrelated.json()).toEqual(error);
      expect(attempts.slice(4)).toEqual([{ image: true, callId: long }, { image: false, callId: long }]);

      const streaming = await post('stream-thread', true);
      expect(streaming.status).toBe(400);
      expect(finishStream).toBeTypeOf('function');
      finishStream!();
      expect(await streaming.text()).toBe(oversizedError);
      const afterOversized = await post('stream-thread');
      expect(afterOversized.status).toBe(400);
      expect(await afterOversized.json()).toEqual(error);
      expect(attempts.slice(-2)).toEqual([{ image: true, callId: long }, { image: false, callId: long }]);
    } finally {
      finishStream?.();
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('fits an oversized WebSocket request under the upstream message limit before forwarding', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      webSocketTransforms: (ctx: { url: string; headers: Readonly<Record<string, string>> }) => { outbound: Transform };
    };
    const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const send = async (input: unknown[], previous_response_id?: string, tools?: unknown[]): Promise<Buffer> => {
      const payload = Buffer.from(JSON.stringify({ ...(previous_response_id ? { previous_response_id } : {}), type: 'response.create', model: 'gpt-5.4', input, tools }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const { outbound } = proxyOpts.webSocketTransforms({ url: '/backend-api/codex/responses', headers: {} });
      const forwarded: Buffer[] = [];
      outbound.on('data', chunk => forwarded.push(chunk));
      const ended = once(outbound, 'end');
      outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume(); const read = once(reader, 'end'); reader.end(Buffer.concat(forwarded)); await read;
      return message;
    };
    const image = { type: 'input_image', image_url: `data:image/png;base64,${Buffer.alloc(3 << 20, 1).toString('base64')}` };

    const long = 'x'.repeat(86);
    const exchange = [{ type: 'custom_tool_call', call_id: long }, { type: 'custom_tool_call_output', call_id: long }];
    const replay = JSON.parse((await send(exchange)).toString()).input;
    expect(replay[0].call_id.length).toBeLessThanOrEqual(64);
    expect(replay[1].call_id).toBe(replay[0].call_id);
    expect(JSON.parse((await send([exchange[1]], 'previous')).toString()).input).toEqual([exchange[1]]);

    const exec = { type: 'custom', name: 'exec', description: 'x'.repeat(1_177_756) };
    const forwarded = JSON.parse((await send(exchange, undefined, [exec])).toString());
    expect(forwarded.tools[0].description).toContain('ALL_TOOLS');
    expect(forwarded.tools[0].description.length).toBeLessThan(1_048_576);
    expect(forwarded.input).toEqual(replay);

    const ordinary = await send([image, image]);
    expect(JSON.parse(ordinary.toString()).input).toEqual([image, image]);

    const oversized = await send([image, image, image, image, image]);
    expect(oversized.length).toBeLessThanOrEqual(12 << 20);
    const input = JSON.parse(oversized.toString()).input;
    expect(input[0]).toMatchObject({ type: 'input_text', text: expect.stringContaining('/tmp/preserved.png') });
    expect(input.at(-1)).toEqual(image);

    const tiny = { type: 'input_image', image_url: 'data:image/png;base64,YQ==' };
    const first = await send(Array.from({ length: 51 }, () => tiny));
    const extended = await send(Array.from({ length: 52 }, () => tiny));
    expect(JSON.parse(first.toString()).input.filter((item: { type: string }) => item.type === 'input_image')).toHaveLength(22);
    expect(JSON.parse(extended.toString()).input.filter((item: { type: string }) => item.type === 'input_image')).toHaveLength(23);
    expect(extended.subarray(0, first.length - 2)).toEqual(first.subarray(0, -2));
    const incremental = await send(Array.from({ length: 52 }, () => tiny), 'prior-response');
    expect(JSON.parse(incremental.toString()).input).toEqual(Array.from({ length: 52 }, () => tiny));
  });

  it('only resolves the websocket upstream for the oauth-bearer spawn identity', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      resolveWebSocketUpstream: (ctx: {
        url: string;
        headers: Readonly<Record<string, string>>;
      }) => string | null;
    };
    const ctx = { url: '/v1/responses', headers: {} };

    host.setCodexProxyAuthInjection('env-key');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBeNull();
    host.setCodexProxyAuthInjection('provider-oauth');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBeNull();
    host.setCodexProxyAuthInjection('oauth-bearer');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBe(
      'https://chatgpt.com/backend-api/codex',
    );
  });

  it('gates hosted owner OpenAI WebSockets with live revocation while declining non-OpenAI and revoked bindings', async () => {
    const host = await freshCodexProxyHost();
    const { bindHostedSessionProvider } = await import('../session-provider-store');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerComposed('remote-owner', 'remote-thread', 'prompt');
    host.registerComposed('remote-xd', 'remote-xd-thread', 'prompt');
    const binding = bindHostedSessionProvider('remote-owner', 'openai', () => true);
    const xdBinding = bindHostedSessionProvider('remote-xd', 'xd', () => true);
    try {
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
        resolveWebSocketUpstream: (ctx: { url?: string; headers: Readonly<Record<string, string>> }) => string | null;
        prepareWebSocketRequest: (ctx: { url: string; headers: Readonly<Record<string, string>> }) => Promise<{
          signal: AbortSignal;
          authorize?: () => boolean;
        }>;
      };
      expect(proxyOpts.resolveWebSocketUpstream({ headers: { 'thread-id': 'remote-thread' } })).toBe('https://chatgpt.com/backend-api/codex');
      expect(proxyOpts.resolveWebSocketUpstream({ headers: { 'thread-id': 'remote-xd-thread' } })).toBeNull();
      expect(proxyOpts.resolveWebSocketUpstream({ headers: { 'thread-id': 'local-thread' } })).toBe('https://chatgpt.com/backend-api/codex');

      const prepared = await proxyOpts.prepareWebSocketRequest({ url: '/v1/responses', headers: { 'thread-id': 'remote-thread' } });
      expect(prepared.signal.aborted).toBe(false);
      expect(prepared.authorize?.()).toBe(true);

      binding.release();
      expect(prepared.signal.aborted).toBe(true);
      expect(prepared.authorize?.()).toBe(false);
      expect(proxyOpts.resolveWebSocketUpstream({ headers: { 'thread-id': 'remote-thread' } })).toBeNull();
    } finally {
      binding.release();
      xdBinding.release();
    }
  });

  it('forgets only the closing session websocket proofs before a provider-route resume', async () => {
    const host = await freshCodexProxyHost();
    const forgetWebSocketStateForThread = vi.fn(() => 1);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      forgetWebSocketStateForThread,
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-switching', 'thread-switching', 'PRODUCT_PROMPT');
    host.registerChildThread('thread-switching', 'thread-switching-child');
    host.registerComposed('session-untouched', 'thread-untouched', 'PRODUCT_PROMPT');

    host.unregister('session-switching');

    expect(forgetWebSocketStateForThread).toHaveBeenCalledTimes(2);
    expect(forgetWebSocketStateForThread).toHaveBeenCalledWith('thread-switching');
    expect(forgetWebSocketStateForThread).toHaveBeenCalledWith('thread-switching-child');
    expect(forgetWebSocketStateForThread).not.toHaveBeenCalledWith('thread-untouched');
  });

  it('declines the next websocket upgrade after a body recovery error is armed', async () => {
    const host = await freshCodexProxyHost();
    const disconnectWebSocketsForThread = vi.fn(() => 2);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      disconnectWebSocketsForThread,
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      resolveWebSocketUpstream: (ctx: {
        url: string;
        headers: Readonly<Record<string, string>>;
      }) => string | null;
    };
    const ctxForThread = (threadId: string) => ({
      url: '/v1/responses',
      headers: { 'thread-id': threadId },
    });

    expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-safe'))).toBe(
      'https://chatgpt.com/backend-api/codex',
    );
    expect(host.armCodexHttpRecovery({
      sessionId: 'session-encrypted',
      threadId: 'thread-encrypted',
      message: 'invalid_encrypted_content',
    })).toBe('encrypted_content');
    expect(host.armCodexHttpRecovery({
      sessionId: 'session-image',
      threadId: 'thread-image',
      message: 'Image generation items without `id` are not supported for this request.',
    })).toBe('image_generation_id');
    expect(host.armCodexHttpRecovery({
      sessionId: 'session-msg-id',
      threadId: 'thread-msg-id',
      message: "Invalid 'input[290].id': 'chatcmpl-8f2a1c_msg_0'. Expected an ID that begins with 'msg'.",
    })).toBe('responses_item_id_prefix');
    expect(host.armCodexHttpRecovery({
      sessionId: 'session-id-length',
      threadId: 'thread-id-length',
      message: 'Bad request',
      additionalDetails: "Invalid 'input[74].id': string too long. Expected a string with maximum length 64, but got a string with length 84 instead.",
    })).toBe('responses_item_id_length');

    expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-encrypted'))).toBeNull();
    expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-id-length'))).toBeNull();
    expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-image'))).toBeNull();
    expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-safe'))).toBe(
      'https://chatgpt.com/backend-api/codex',
    );
    expect(disconnectWebSocketsForThread).toHaveBeenCalledWith('thread-encrypted');
    expect(disconnectWebSocketsForThread).toHaveBeenCalledWith('thread-image');
  });

  it.each((['shared', 'custom-context', 'control-plane'] as const).flatMap(proxyKind =>
    ['fc', 'msg'].map(prefix => ({ proxyKind, prefix })),
  ))('repairs $prefix IDs after a WebSocket rejection on the $proxyKind proxy, preserving sibling connections', async ({ proxyKind, prefix }) => {
    const host = await freshCodexProxyHost();
    const errorMessage = `Invalid 'input[285].id': '${prefix}_legacy'. Expected an ID that begins with 'ctc'.`;
    const legacy = { model: 'gpt-6', input: [
      { type: 'custom_tool_call', id: `${prefix}_legacy`, name: 'exec', call_id: 'call_legacy', input: 'text(1)' },
      { type: 'custom_tool_call_output', id: 'ctco_result', call_id: 'call_legacy', output: '1' },
    ] };
    const httpBodies: Array<{ input: typeof legacy.input }> = [];
    const wsBodies: unknown[] = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      httpBodies.push(body);
      const valid = body.input[0].id === 'ctc_legacy';
      res.writeHead(valid ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(valid ? { output: [] } : { error: { message: errorMessage } }));
    });
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', data => {
        const body = JSON.parse(data.toString());
        wsBodies.push(body);
        ws.send(JSON.stringify(body.input ? { error: { message: errorMessage } } : { pong: true }));
      });
    }));
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        upstream: upstreamUrl,
        resolveOutboundProxy: () => null,
        resolveWebSocketUpstream: ctx => opts.resolveWebSocketUpstream?.(ctx) ? upstreamUrl : null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }),
    );
    host.setCodexProxyAuthInjection('oauth-bearer');
    const clients: WebSocket[] = [];
    try {
      let proxyUrl: string;
      if (proxyKind === 'shared') {
        await host.ensureCodexProxyReady();
        proxyUrl = host.getCodexProxyEndpoint()!;
      } else if (proxyKind === 'custom-context') {
        await host.ensureCodexCustomContextProxyReady('context-recovery', 'oauth-bearer', []);
        proxyUrl = host.getCodexCustomContextProxyEndpoint('context-recovery');
      } else {
        await host.ensureCodexControlPlaneProxyReady('oauth-bearer');
        proxyUrl = host.getCodexControlPlaneProxyEndpoint('oauth-bearer');
      }
      await host.ensureCodexCustomContextProxyReady('context-sibling', 'oauth-bearer', []);
      host.registerComposed('session-bad-ids', 'thread-bad-ids', 'PRODUCT_PROMPT');
      host.registerComposed('session-good-ids', 'thread-good-ids', 'PRODUCT_PROMPT');
      const connect = async (thread: string, endpoint = proxyUrl) => {
        const client = new WebSocket(endpoint.replace(/^http/, 'ws') + '/v1/responses', { headers: { 'thread-id': thread } });
        clients.push(client);
        await once(client, 'open');
        return client;
      };
      const bad = await connect('thread-bad-ids');
      const good = await connect('thread-good-ids');
      const independent = await connect('thread-independent', host.getCodexCustomContextProxyEndpoint('context-sibling'));
      expect(host.armCodexHttpRecovery({ sessionId: 'session-unknown', threadId: 'thread-without-socket', message: errorMessage })).toBeNull();
      const rejection = once(bad, 'message');
      bad.send(JSON.stringify(legacy));
      const [payload] = await rejection;
      expect(wsBodies[0]).toEqual(legacy);
      expect(httpBodies).toHaveLength(0);
      const closed = once(bad, 'close');
      expect(host.armCodexHttpRecovery({ sessionId: 'session-bad-ids', threadId: 'thread-bad-ids', message: JSON.parse(payload.toString()).error.message })).toBe('tool_item_id');
      await closed;
      const retry = new WebSocket(proxyUrl.replace(/^http/, 'ws') + '/v1/responses', { headers: { 'thread-id': 'thread-bad-ids' } });
      clients.push(retry);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        retry.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
        retry.once('error', reject);
      });
      expect(status).toBe(426);
      for (const endpoint of ['/v1/responses', '/v1/responses/compact']) {
        const code = await new Promise<number | undefined>((resolve, reject) => {
          const req = httpRequest(proxyUrl + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-bad-ids' } }, res => {
            res.resume(); res.once('end', () => resolve(res.statusCode));
          });
          req.once('error', reject); req.end(JSON.stringify(legacy));
        });
        expect(code).toBe(200);
      }
      expect(httpBodies).toHaveLength(2);
      for (const body of httpBodies) expect(body.input).toEqual([{ ...legacy.input[0], id: 'ctc_legacy' }, legacy.input[1]]);
      host.unregister('session-bad-ids');
      host.registerComposed('session-bad-ids', 'thread-bad-ids', 'PRODUCT_PROMPT');
      const resumed = await connect('thread-bad-ids');
      const resumedClosed = once(resumed, 'close');
      host.unregister('session-bad-ids');
      await resumedClosed;
      for (const sibling of [good, independent]) {
        expect(sibling.readyState).toBe(WebSocket.OPEN);
        const pong = once(sibling, 'message'); sibling.send(JSON.stringify({ ping: true }));
        expect(JSON.parse((await pong)[0].toString())).toEqual({ pong: true });
      }
    } finally {
      for (const client of clients) { client.on('error', () => {}); client.terminate(); }
      for (const ws of wss.clients) ws.terminate();
      host.unregister('session-bad-ids'); host.unregister('session-good-ids');
      await host.disposeCodexProxy();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it.each((['shared', 'custom-context', 'control-plane'] as const).flatMap(proxyKind =>
    ['gpt-6.1-sol', 'gpt-6-astra'].map(model => ({ proxyKind, model })),
  ))('recovers DeepSeek reasoning on $proxyKind → $model without losing conversation history', async ({ proxyKind, model }) => {
    const host = await freshCodexProxyHost(true);
    const errorMessage = "Invalid 'input[15].content': array too long. Expected an array with maximum length 0, but got an array with length 1 instead.";
    const reasoning = { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Provider-private reasoning' }], encrypted_content: 'deepseek-blob' };
    const kept = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue verification' }] },
      { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'openai-blob' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The service is running.' }] },
      { type: 'function_call', id: 'fc_native', call_id: 'call_native', name: 'inspect', arguments: '{}' },
      { type: 'function_call_output', id: 'fco_native', call_id: 'call_native', output: 'Verified' },
      { type: 'compaction', encrypted_content: 'compaction-blob' },
    ];
    const history = { model, input: [reasoning, ...kept] };
    const original = JSON.stringify(history);
    const httpBodies: Array<{ input: unknown[] }> = [];
    const wsBodies: unknown[] = [];
    let rejectRawReasoning = true;
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      httpBodies.push(body);
      const valid = !rejectRawReasoning || !body.input.some((item: { content?: unknown; type?: string }) => item.type === 'reasoning' && Array.isArray(item.content) && item.content.length > 0);
      res.writeHead(valid ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(valid ? { output: [] } : { error: { message: errorMessage, code: 'array_above_max_length' } }));
    });
    const wss = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
      ws.on('message', data => {
        const body = JSON.parse(data.toString());
        wsBodies.push(body);
        ws.send(JSON.stringify(body.input ? { error: { message: errorMessage } } : { pong: true }));
      });
    }));
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts, upstream: upstreamUrl, resolveOutboundProxy: () => null,
        resolveWebSocketUpstream: ctx => opts.resolveWebSocketUpstream?.(ctx) ? upstreamUrl : null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }),
    );
    host.setCodexProxyAuthInjection('oauth-bearer');
    const clients: WebSocket[] = [];
    try {
      let proxyUrl: string;
      if (proxyKind === 'shared') {
        await host.ensureCodexProxyReady();
        proxyUrl = host.getCodexProxyEndpoint()!;
      } else if (proxyKind === 'custom-context') {
        await host.ensureCodexCustomContextProxyReady('context-reasoning', 'oauth-bearer', []);
        proxyUrl = host.getCodexCustomContextProxyEndpoint('context-reasoning');
      } else {
        await host.ensureCodexControlPlaneProxyReady('oauth-bearer');
        proxyUrl = host.getCodexControlPlaneProxyEndpoint('oauth-bearer');
      }
      host.registerComposed('session-reasoning', 'thread-reasoning', 'PRODUCT_PROMPT');
      host.registerComposed('session-sibling', 'thread-sibling', 'PRODUCT_PROMPT');
      const connect = async (thread: string) => {
        const client = new WebSocket(proxyUrl.replace(/^http/, 'ws') + '/v1/responses', { headers: { 'thread-id': thread } });
        clients.push(client);
        await once(client, 'open');
        return client;
      };
      const bad = await connect('thread-reasoning');
      const sibling = await connect('thread-sibling');
      expect(host.armCodexHttpRecovery({ sessionId: 'unknown', threadId: 'unknown', message: errorMessage })).toBeNull();
      const rejection = once(bad, 'message');
      bad.send(original);
      const [payload] = await rejection;
      expect(wsBodies[0]).toEqual(history);
      const closed = once(bad, 'close'); bad.close(); await closed;
      expect(host.armCodexHttpRecovery({ sessionId: 'session-reasoning', threadId: 'thread-reasoning', message: 'Bad request', additionalDetails: JSON.parse(payload.toString()).error.message })).toBe('responses_reasoning_content');
      const retry = new WebSocket(proxyUrl.replace(/^http/, 'ws') + '/v1/responses', { headers: { 'thread-id': 'thread-reasoning' } });
      clients.push(retry);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        retry.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
        retry.once('error', reject);
      });
      expect(status).toBe(426);
      const post = (threadId = 'thread-reasoning') => new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(proxyUrl + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': threadId } }, res => {
          res.resume(); res.once('end', () => resolve(res.statusCode));
        });
        req.once('error', reject); req.end(original);
      });
      expect(await post()).toBe(200);
      expect(httpBodies).toHaveLength(1);
      expect(httpBodies[0].input).toEqual(kept);
      expect(await post()).toBe(200);
      expect(httpBodies).toHaveLength(2);
      expect(httpBodies[1].input).toEqual(kept);
      host.registerComposed('session-http-only', 'thread-http-only', 'PRODUCT_PROMPT');
      expect(await post('thread-http-only')).toBe(200);
      expect(httpBodies).toHaveLength(4);
      expect(httpBodies[2].input).toEqual(history.input);
      expect(httpBodies[3].input).toEqual(kept);
      expect(JSON.stringify(history)).toBe(original);
      expect(sibling.readyState).toBe(WebSocket.OPEN);
      const pong = once(sibling, 'message'); sibling.send(JSON.stringify({ ping: true }));
      expect(JSON.parse((await pong)[0].toString())).toEqual({ pong: true });
      host.unregister('session-reasoning');
      host.registerComposed('session-reasoning', 'thread-reasoning', 'PRODUCT_PROMPT');
      rejectRawReasoning = false;
      expect(await post()).toBe(200);
      expect(httpBodies).toHaveLength(5);
      expect(httpBodies[4].input).toEqual(history.input);
    } finally {
      for (const client of clients) { client.on('error', () => {}); client.terminate(); }
      for (const ws of wss.clients) ws.terminate();
      host.unregister('session-reasoning'); host.unregister('session-sibling'); host.unregister('session-http-only');
      await host.disposeCodexProxy();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      mockState.realStripTransforms = false;
    }
  });

  it('preserves Guardian reasoning after switching its routed model back', async () => {
    const host = await freshCodexProxyHost(true);
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const errorMessage = "Invalid 'input[0].content': array too long. Expected an array with maximum length 0, but got an array with length 1 instead.";
    const history = {
      model: 'codex-auto-review',
      input: [
        { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Valid DeepSeek reasoning' }], encrypted_content: 'deepseek-blob' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the change' }] },
      ],
    };
    const original = JSON.stringify(history);
    const headers = {
      'thread-id': 'guardian-reasoning-child',
      'x-openai-subagent': 'guardian',
      'x-codex-parent-thread-id': 'guardian-reasoning-parent',
    };
    const bodies: Array<typeof history> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      bodies.push(body);
      const rejected = body.model === 'gpt-6.1-sol' && body.input.some((item: { type?: string }) => item.type === 'reasoning');
      res.writeHead(rejected ? 400 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(rejected ? { error: { message: errorMessage } } : { output: [] }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts, upstream: upstreamUrl, resolveOutboundProxy: () => null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }),
    );
    try {
      host.setCodexProxyAuthInjection('env-key');
      host.setCodexProxyGatewayKeyReader(() => 'fixture-gateway-key');
      setSessionProvider('guardian-reasoning-session', 'xd');
      host.registerReviewerRouteContext('guardian-reasoning-session', 'guardian-reasoning-parent', 'gpt-6.1-sol');
      await host.ensureCodexProxyReady();
      const proxyUrl = host.getCodexProxyEndpoint()!;
      const post = () => new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(proxyUrl + '/v1/responses', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' } }, res => {
          res.resume(); res.once('end', () => resolve(res.statusCode));
        });
        req.once('error', reject); req.end(original);
      });
      expect(await post()).toBe(200);
      expect(bodies).toHaveLength(2);
      expect(bodies.at(-1)?.input).toEqual(history.input.slice(1));
      const afterRecovery = bodies.length;
      expect(await post()).toBe(200);
      expect(bodies).toHaveLength(afterRecovery + 1);
      expect(bodies.at(-1)?.input).toEqual(history.input.slice(1));
      host.registerReviewerRouteContext('guardian-reasoning-session', 'guardian-reasoning-parent', 'deepseek/deepseek-v4');
      expect(await post()).toBe(200);
      expect(bodies).toHaveLength(afterRecovery + 2);
      expect(bodies.at(-1)?.input).toEqual(history.input);
      expect(JSON.stringify(history)).toBe(original);
    } finally {
      host.unregister('guardian-reasoning-session');
      clearSessionProvider('guardian-reasoning-session');
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      mockState.realStripTransforms = false;
    }
  });

  it.each(['collaboration', 'multi_agent_v1', 'multi_agent_v2'])('marks restored %s collaboration calls after namespace lowering (#9183)', async namespace => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    await host.ensureCodexProxyReady();
    host.registerComposed('marker-session', 'marker-thread', 'PRODUCT_PROMPT');
    setSessionProvider('marker-session', 'xd');
    try {
      const config = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
      const names = ['spawn_agent', 'send_message', 'followup_task'];
      let current: any = { model, tools: [{ type: 'namespace', name: namespace, tools: names.map(name => ({
        type: 'function', name, parameters: { type: 'object', properties: { message: { type: 'string', encrypted: true } } },
      })) }] };
      const original = current;
      const ctx = { reqId: 1, method: 'POST', url: '/responses', upstreamBase: XD_GATEWAY_BASE_URL + '/v1', headers: { 'thread-id': 'marker-thread' } };
      for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
      expect(current.tools.map((tool: any) => tool.name)).toEqual(names.map(name => `${namespace}__${name}`));
      for (const tool of current.tools) expect(tool.parameters.properties.message).not.toHaveProperty('encrypted');
      const calls = names.map((name, i) => ({ type: 'function_call', name: `${namespace}__${name}`, call_id: `c${i}`, arguments: '{"message":"task"}' }));
      const events = calls.flatMap(item => [
        { type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      ]).concat([{ type: 'response.completed', response: { output: calls } }] as any);
      const nativeCalls = names.flatMap(name => [
        { type: 'function_call', namespace, name, arguments: '{"message":"synthetic-opaque"}' },
        ...[[], ['message'], null, 'invalid'].map(encrypted_function_args => ({ type: 'function_call', namespace, name,
          arguments: '{"message":"synthetic-opaque"}', encrypted_function_args })),
      ]);
      const nativeEvents = nativeCalls.flatMap(item => [
        { type: 'response.output_item.added', item }, { type: 'response.output_item.done', item },
      ]).concat([{ type: 'response.completed', response: { output: nativeCalls } }] as any);
      const nativeWire = nativeEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
      const upstream = createServer(async (req, res) => {
        await new Promise<void>(resolve => { req.once('end', resolve); req.resume(); });
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end(req.headers['x-synthetic-native']
          ? nativeWire : events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
      });
      await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
      const { createAnthropicCompatProxy } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      let delivery: Awaited<ReturnType<typeof createAnthropicCompatProxy>> | undefined;
      let wire = '';
      try {
        delivery = await createAnthropicCompatProxy({ upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
          transformRequest: config.transformRequest.map((transform: any) => (body: unknown, context: any) =>
            context.headers['x-synthetic-native'] ? null : transform(body, { ...context, upstreamBase: ctx.upstreamBase })),
          transformResponse: config.transformResponse, requestGuard: config.requestGuard });
        const response = await fetch(`${delivery.url}/responses`, { method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'marker-thread' }, body: JSON.stringify(original) });
        expect(response.ok).toBe(true);
        wire = await response.text();
        const nativeResponse = await fetch(`${delivery.url}/responses`, { method: 'POST', headers: {
          'content-type': 'application/json', 'thread-id': 'marker-thread', 'x-synthetic-native': 'true',
          'x-cindy-plaintext': 'true',
        }, body: JSON.stringify(original) });
        expect(nativeResponse.ok).toBe(true);
        expect(await nativeResponse.text()).toBe(nativeWire);
      } finally {
        await delivery?.dispose(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve()));
      }
      const output = wire.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      const restored = output.flatMap(event => event.item ? [event.item] : event.response?.output ?? []);
      expect(restored).toHaveLength(9);
      for (const call of restored) {
        expect(call).toMatchObject({ namespace, name: expect.stringMatching(/^(spawn_agent|send_message|followup_task)$/), encrypted_function_args: [], arguments: '{"message":"task"}' });
      }
    } finally {
      host.unregister('marker-session'); clearSessionProvider('marker-session'); setXdGatewayModels([]);
    }
  });

  it('keeps text-only enforcement frozen while normalizing collaboration replies (#9183)', async () => {
    const host = await freshCodexProxyHost();
    const { registerCodexTextOnlyPolicy } = await import('../codex-text-only-policy.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    await host.ensureCodexProxyReady();
    const config = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
    const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'marker-text-only' } };
    let disabled = false;
    const release = registerCodexTextOnlyPolicy('marker-text-only', () => disabled);
    try {
      expect(config.requestGuard({ ...ctx, url: '/images/generations' })).toBeNull();
      disabled = true;
      const guard = config.requestGuard(ctx);
      const request = { model: 'synthetic', tools: [{ type: 'function', name: 'spawn_agent' }] };
      expect(JSON.parse(guard.transformBody(Buffer.from(JSON.stringify(request))).toString())).toMatchObject({ tools: [], tool_choice: 'none' });
      disabled = false;
      const stream = guard.response({ 'content-type': 'text/event-stream' });
      const read = (async () => { for await (const chunk of stream) void chunk; })();
      stream.end(`data: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', arguments: '{"message":"task"}' } })}\n\n`);
      await expect(read).rejects.toThrow('text-only');
    } finally { disabled = false; release(); }
  });

  it('repairs null array fields in passthrough Responses SSE before Codex parses them (#4251)', async () => {
    const host = await freshCodexProxyHost();
    const upstreamEvents = [
      { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: null } },
      { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_2', type: 'message', status: 'in_progress', role: 'assistant', content: null } },
      { type: 'response.output_text.delta', item_id: 'msg_2', output_index: 1, content_index: 0, delta: '我查一下' },
      { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_3', type: 'function_call', status: 'in_progress', call_id: 'call_3', name: 'exec', arguments: '' } },
      { type: 'response.function_call_arguments.done', item_id: 'fc_3', output_index: 2, arguments: JSON.stringify({ input: 'ls' }) },
      { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_3', type: 'function_call', status: 'completed', call_id: 'call_3', name: 'exec', arguments: JSON.stringify({ input: 'ls' }) } },
      { type: 'response.completed', response: { id: 'resp_1', output: [
        { id: 'rs_1', type: 'reasoning', summary: null },
        { id: 'msg_2', type: 'message', role: 'assistant', content: null },
      ], usage: { input_tokens: 1, output_tokens: 1 } } },
    ];
    const upstream = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      for (const event of upstreamEvents) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        upstream: upstreamUrl,
        resolveOutboundProxy: () => null,
        routingTransform: async (body, ctx) => ({ ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl }),
      }),
    );
    host.setCodexProxyAuthInjection('oauth-bearer');
    try {
      await host.ensureCodexProxyReady();
      const proxyUrl = host.getCodexProxyEndpoint()!;
      const post = (body: Record<string, unknown>) => new Promise<string>((resolve, reject) => {
        const req = httpRequest(proxyUrl + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        req.once('error', reject);
        req.end(JSON.stringify(body));
      });
      const parse = (raw: string) => raw.split('\n\n').filter(Boolean).map(frame =>
        JSON.parse(frame.split('\n').find(line => line.startsWith('data: '))!.slice(6)) as {
          type: string; item?: Record<string, unknown>; response?: { output: Array<Record<string, unknown>> };
        });

      const plain = parse(await post({ model: 'gpt-6', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }));
      expect(plain.map(event => event.type)).toEqual(upstreamEvents.map(event => event.type));
      expect(plain[0]?.item).toEqual({ id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: [] });
      expect(plain[1]?.item).toEqual({ id: 'msg_2', type: 'message', status: 'in_progress', role: 'assistant', content: [] });
      expect(plain[3]?.item).toEqual(upstreamEvents[3]!.item);
      expect(plain[6]?.response?.output).toEqual([
        { id: 'rs_1', type: 'reasoning', summary: [] },
        { id: 'msg_2', type: 'message', role: 'assistant', content: [] },
      ]);

      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]![0] as {
        transformResponse: (ctx: Record<string, unknown>) => unknown;
      };
      const responseCtx = (contentType: string) => ({
        reqId: 999, method: 'POST', url: '/v1/responses', upstreamBase: upstreamUrl, status: 200,
        requestHeaders: {}, responseHeaders: { 'content-type': contentType }, requestBody: Buffer.alloc(0),
      });
      expect(proxyOpts.transformResponse(responseCtx('application/json'))).toBeNull();
      expect(proxyOpts.transformResponse(responseCtx('text/event-stream'))).toBeInstanceOf(Transform);
    } finally {
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it.each([
    ...['fc', 'fco', 'ctc', 'ctco'].map((prefix): [string, string | null] => [
      `Invalid 'input[169].id': 'msg_history'. Expected an ID that begins with '${prefix}'.`, 'tool_item_id',
    ]),
    [JSON.stringify({ error: { message: 'Invalid "input[169].id": "msg_history". Expected an ID that begins with "ctc".' } }), 'tool_item_id'],
    ["Invalid 'input[169].call_id': 'msg_history'. Expected an ID that begins with 'ctc'.", null],
    ["Invalid 'input[169].id': 'msg_history'. Expected an ID that begins with 'msg'.", 'responses_item_id_prefix'],
    ["Invalid 'input[169].id': 'MSG_history'. Expected an ID that begins with 'ctc'.", null],
    ["Invalid 'input[2].id': 'ctc_old'. Expected an ID that begins with 'fc'.", 'tool_item_id'],
    [JSON.stringify({ error: { message: "Invalid \"input[2].id\": \"fco_old\". Expected an ID that begins with \"ctco\"." } }), 'tool_item_id'],
    ["Invalid 'input[2].call_id': 'fc_old'. Expected an ID that begins with 'ctc'.", null],
    ["Invalid 'input[2].id': 'fc_old'. Expected an ID that begins with 'msg'.", null],
    ...['fc', 'fco', 'ctc', 'ctco'].map((prefix): [string, string] => [
      `Invalid 'input[2].id': 'unknown_old'. Expected an ID that begins with '${prefix}'.`, 'responses_item_id_prefix',
    ]),
    ["Invalid 'input[5].id': 'call_00_nRi4LX3KqCkex4kDJqBo0978'. Expected an ID that begins with 'ctc'.", 'tool_item_id'],
    [JSON.stringify({ error: { message: "Invalid \"input[5].id\": \"call_fn\". Expected an ID that begins with \"fc\"." } }), 'tool_item_id'],
    ["Invalid 'input[5].call_id': 'call_fn'. Expected an ID that begins with 'ctc'.", null],
    ["Invalid 'input[5].id': 'CALL_fn'. Expected an ID that begins with 'ctc'.", null],
    ["Invalid 'input[2].id': 'FC_old'. Expected an ID that begins with 'ctc'.", null],
    ['invalid_value', null],
  ])('classifies Responses item prefix errors: %s', async (message, expected) => {
    const host = await freshCodexProxyHost();
    const disconnect = vi.fn(() => 1);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', disconnectWebSocketsForThread: disconnect, dispose: vi.fn(async () => undefined) });
    await host.ensureCodexProxyReady();
    expect(host.armCodexHttpRecovery({ sessionId: 'session-prefix', threadId: 'thread-prefix', message: 'Bad request', additionalDetails: message })).toBe(expected);
    expect(disconnect).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it('keeps the parent websocket while routed and unregistered children use HTTP', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gateway-subagent-key');
    host.registerComposed(
      'session-ws-parent',
      'thread-ws-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'xd',
          catalogModel: 'codex/gpt-5.6-sol',
          reasoningEffort: null,
        },
      },
    );

    try {
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
        resolveWebSocketUpstream: (ctx: {
          url: string;
          headers: Readonly<Record<string, string>>;
        }) => string | null;
      };
      const ctxForThread = (threadId: string, extra: Record<string, string> = {}) => ({
        url: '/v1/responses',
        headers: { 'thread-id': threadId, ...extra },
      });
      const ctxForCodex145ChildPrewarm = (
        threadId: string,
        sessionId: string,
        parentThreadId: string,
      ) => ctxForThread(threadId, {
        'session-id': sessionId,
        'x-client-request-id': threadId,
        'x-openai-subagent': 'collab_spawn',
        'x-codex-parent-thread-id': parentThreadId,
      });

      expect(proxyOpts.resolveWebSocketUpstream(ctxForThread('thread-ws-parent'))).toBe(
        'https://chatgpt.com/backend-api/codex',
      );
      host.registerChildThread('thread-ws-parent', 'thread-ws-child');
      expect(proxyOpts.resolveWebSocketUpstream(ctxForCodex145ChildPrewarm(
        'thread-ws-child',
        'session-ws-child',
        'thread-ws-parent',
      ))).toBeNull();
      expect(proxyOpts.resolveWebSocketUpstream(ctxForCodex145ChildPrewarm(
        'thread-ws-child-2',
        'session-ws-child-2',
        'thread-ws-parent',
      ))).toBeNull();
      await expect(Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-5.6-sol', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-ws-child-2' },
        },
      ))).resolves.toEqual({
        headerOverride: { authorization: 'Bearer gateway-subagent-key' },
      });
      expect(proxyOpts.resolveWebSocketUpstream(ctxForCodex145ChildPrewarm(
        'thread-openai-child',
        'session-openai-child',
        'thread-openai-main',
      ))).toBeNull();
    } finally {
      host.unregister('session-ws-parent');
      host.setCodexProxyGatewayKeyReader(() => null);
      host.clearCodexProxyAuthInjection();
    }
  });

  it.each(['custom-context', 'control-plane'] as const)(
    'recovers encrypted history on a %s proxy while preserving other threads', async (kind) => {
      const host = await freshCodexProxyHost();
      const sharedDisconnect = vi.fn(() => 0);
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210', disconnectWebSocketsForThread: sharedDisconnect,
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const sockets = new Set(['thread-target', 'thread-sibling']);
      const disconnect = vi.fn((id: string) => Number(sockets.delete(id)));
      const forget = vi.fn();
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43211', disconnectWebSocketsForThread: disconnect,
        forgetWebSocketStateForThread: forget, dispose: vi.fn(async () => undefined),
      });
      if (kind === 'custom-context') {
        await host.ensureCodexCustomContextProxyReady('context-target', 'oauth-bearer', []);
      } else {
        await host.ensureCodexControlPlaneProxyReady('oauth-bearer');
      }
      host.registerComposed('session-target', 'thread-target', 'PRODUCT_PROMPT');
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[1][0];
      expect(host.armCodexHttpRecovery({
        sessionId: 'session-target', threadId: 'thread-target', message: 'invalid_encrypted_content',
      })).toBe('encrypted_content');
      expect(disconnect).toHaveBeenCalledWith('thread-target');
      expect(sockets).toEqual(new Set(['thread-sibling']));
      expect(proxyOpts.resolveWebSocketUpstream({
        url: '/v1/responses', headers: { 'thread-id': 'thread-target' },
      })).toBeNull();
      expect(proxyOpts.resolveWebSocketUpstream({
        url: '/v1/responses', headers: { 'thread-id': 'thread-sibling' },
      })).toBe('https://chatgpt.com/backend-api/codex');
      host.unregister('session-target');
      expect(forget).toHaveBeenCalledExactlyOnceWith('thread-target');
      expect(proxyOpts.resolveWebSocketUpstream({
        url: '/v1/responses', headers: { 'thread-id': 'thread-target' },
      })).toBe('https://chatgpt.com/backend-api/codex');
    },
  );

  it('keeps native websocket behavior when no scoped socket can be recovered safely', async () => {
    const host = await freshCodexProxyHost();
    const disconnectWebSocketsForThread = vi.fn(() => 0);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      disconnectWebSocketsForThread,
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      resolveWebSocketUpstream: (ctx: {
        url: string;
        headers: Readonly<Record<string, string>>;
      }) => string | null;
    };
    const ctx = {
      url: '/v1/responses',
      headers: { 'thread-id': 'thread-unscoped' },
    };

    expect(host.armCodexHttpRecovery({
      sessionId: 'session-unscoped',
      threadId: 'thread-unscoped',
      message: 'invalid_encrypted_content',
    })).toBeNull();
    expect(disconnectWebSocketsForThread).toHaveBeenCalledWith('thread-unscoped');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBe(
      'https://chatgpt.com/backend-api/codex',
    );
  });

  it('arms recovery for a thread whose scoped socket codex already closed', async () => {
    const host = await freshCodexProxyHost();
    const disconnectWebSocketsForThread = vi.fn(() => 0);
    const hasProvenWebSocketForThread = vi.fn((threadId: string) => threadId === 'thread-closed');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      disconnectWebSocketsForThread,
      hasProvenWebSocketForThread,
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      resolveWebSocketUpstream: (ctx: {
        url: string;
        headers: Readonly<Record<string, string>>;
      }) => string | null;
    };
    const upgrade = (threadId: string) => proxyOpts.resolveWebSocketUpstream({
      url: '/v1/responses',
      headers: { 'thread-id': threadId },
    });

    expect(host.armCodexHttpRecovery({
      sessionId: 'session-closed',
      threadId: 'thread-closed',
      message: 'invalid_encrypted_content',
    })).toBe('encrypted_content');
    expect(disconnectWebSocketsForThread).toHaveBeenCalledWith('thread-closed');
    expect(hasProvenWebSocketForThread).toHaveBeenCalledWith('thread-closed');
    expect(upgrade('thread-closed')).toBeNull();
    expect(upgrade('thread-elsewhere')).toBe('https://chatgpt.com/backend-api/codex');

    expect(host.armCodexHttpRecovery({
      sessionId: 'session-anon',
      threadId: 'thread-anon',
      message: 'invalid_encrypted_content',
    })).toBeNull();
    expect(upgrade('thread-anon')).toBe('https://chatgpt.com/backend-api/codex');

    host.unregister('session-closed');
    expect(upgrade('thread-closed')).toBe('https://chatgpt.com/backend-api/codex');
  });

  it('arming recovery for a child thread preserves its parent and sibling routes', async () => {
    const host = await freshCodexProxyHost();
    const disconnectWebSocketsForThread = vi.fn(() => 2);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      disconnectWebSocketsForThread,
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    host.registerComposed('session-family', 'thread-parent', 'PRODUCT_PROMPT');
    expect(host.registerChildThread('thread-parent', 'thread-child')).toBe(true);
    expect(host.registerChildThread('thread-parent', 'thread-sibling')).toBe(true);

    expect(host.armCodexHttpRecovery({
      sessionId: 'session-family',
      threadId: 'thread-child',
      message: 'invalid_encrypted_content',
    })).toBe('encrypted_content');

    expect(mockState.capturedRegistry?.get('thread-parent')).toBe('PRODUCT_PROMPT');
    expect(mockState.capturedRegistry?.get('thread-child')).toBe('PRODUCT_PROMPT');
    expect(mockState.capturedRegistry?.get('thread-sibling')).toBe('PRODUCT_PROMPT');
    expect(disconnectWebSocketsForThread).toHaveBeenCalledWith('thread-child');

    host.unregister('session-family');
    expect(mockState.capturedRegistry?.get('thread-parent')).toBeUndefined();
    expect(mockState.capturedRegistry?.get('thread-child')).toBeUndefined();
    expect(mockState.capturedRegistry?.get('thread-sibling')).toBeUndefined();
  });

  it('clears the websocket recovery fallback when its session is unregistered', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      disconnectWebSocketsForThread: vi.fn(() => 1),
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0][0] as {
      resolveWebSocketUpstream: (ctx: {
        url: string;
        headers: Readonly<Record<string, string>>;
      }) => string | null;
    };
    const ctx = {
      url: '/v1/responses',
      headers: { 'thread-id': 'thread-recovery' },
    };
    expect(host.armCodexHttpRecovery({
      sessionId: 'session-recovery',
      threadId: 'thread-recovery',
      message: 'invalid_encrypted_content',
    })).toBe('encrypted_content');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBeNull();

    host.unregister('session-recovery');
    expect(proxyOpts.resolveWebSocketUpstream(ctx)).toBe(
      'https://chatgpt.com/backend-api/codex',
    );
  });

  it('falls back to direct gateway /v1 endpoint when proxy is not ready', async () => {
    const host = await freshCodexProxyHost();

    expect(host.getCodexProxyEndpoint()).toBe(`${XD_GATEWAY_BASE_URL}/v1`);
  });

  it('keeps Sub2API-discovered Grok effort in the outgoing Responses body', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider, parseModelsListResponse, mergeDiscoveredRuntimeModels } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const models = parseModelsListResponse({ data: [{ id: 'grok-4.7',
      supportsReasoningEffort: true, reasoningEffort: 'high',
      service_tiers: [{ id: 'priority' }], input_modalities: ['text', 'image'],
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(value => ({ value, label: value })),
    }] })!;
    const stored = JSON.parse(JSON.stringify(mergeDiscoveredRuntimeModels([], models)));
    const provider = buildUserProvider({ id: 'sub2api', name: 'Sub2API', runtimes: {
      codex: { baseUrl: 'https://sub2api.example/custom/v1', wireProtocol: 'openai-responses', models: stored },
    } });
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed('sub2api-session', 'sub2api-thread', '');
    setSessionProvider('sub2api-session', provider.id);
    setCustomProviders([provider]);
    try {
      await host.ensureCodexProxyReady();
      let body: unknown = { model: 'grok-4.7', input: [], reasoning: { effort: 'xhigh' }, service_tier: 'priority' };
      for (const transform of mockState.createAnthropicCompatProxy.mock.calls[0][0].transformRequest) {
        const next = transform(body, { method: 'POST', url: '/responses', headers: { 'thread-id': 'sub2api-thread' } });
        if (next !== null && next !== undefined) body = next;
      }
      expect(body).toHaveProperty('reasoning.effort', 'xhigh');
      expect(body).toHaveProperty('service_tier', 'priority');
    } finally {
      clearSessionProvider('sub2api-session');
      setCustomProviders([]);
    }
  });

  const namedPool = 'openai-sub-12345678';
  it.each([
    { route: 'direct', pool: null, supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'direct', pool: null, supported: false, native: 'disabled', expected: null },
    { route: 'smart', pool: null, supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'smart', pool: null, supported: true, native: 'high', expected: 'high' },
    { route: 'smart', pool: null, supported: false, native: 'disabled', expected: 'high' },
    { route: 'direct', pool: 'openai', supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'direct', pool: 'openai', supported: false, native: 'disabled', expected: null },
    { route: 'smart', pool: 'openai', supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'smart', pool: 'openai', supported: true, native: 'high', expected: 'high' },
    { route: 'smart', pool: 'openai', supported: false, native: 'disabled', expected: 'high' },
    { route: 'direct', pool: namedPool, supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'direct', pool: namedPool, supported: false, native: 'disabled', expected: null },
    { route: 'direct', pool: namedPool, supported: undefined, native: 'disabled', expected: null },
    { route: 'smart', pool: namedPool, supported: false, native: 'disabled', expected: 'high' },
    { route: 'engine', pool: namedPool, supported: true, native: 'disabled', expected: 'disabled' },
    { route: 'other-pool', pool: 'openai', supported: true, native: 'disabled', expected: 'high' },
    { route: 'other-pool', pool: namedPool, supported: true, native: 'disabled', expected: 'high' },
  ])('reconciles native $native on $route with persistent support $supported in $pool', async ({ route, pool, supported, native, expected }) => {
    const host = await freshCodexProxyHost();
    const { setDiscoveredCodexModels, setSubscriptionPoolProviders } = await import('../active-catalog.js');
    const { mapCodexModelsToCatalog } = await import('../codexModelMapping.js');
    const { withParentReasoningEffort } = await import('../codex-smart-subagent-routing.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.setCodexProxyAuthInjection('oauth-bearer');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const model = 'gpt-6.3-astra';
    const session = 'smart-persistent';
    const headers: Record<string, string> = {};
    const providerId = pool ?? 'openai';
    const globalSupport = pool ? !supported : supported;
    const accountEfforts = supported ? ['high', 'persistent'] as const : ['high'] as const;
    let release: (() => void) | undefined;
    let unbind: (() => void) | undefined;
    try {
      setSubscriptionPoolProviders([{ id: namedPool, name: 'Team', kind: 'openai' }]);
      setDiscoveredCodexModels(pool && route === 'smart' ? [] : mapCodexModelsToCatalog({ models: [{
        slug: model, visibility: 'list', supported_in_api: true,
        supported_reasoning_levels: (globalSupport ? ['high', 'persistent'] : ['high']).map(effort => ({ effort })),
      }] }));
      if (pool) {
        const { registerSessionSubscriptionAccount, bindNativePoolSessionExecution } = await import('../../subscription-accounts/session.js');
        const account = {
          id: 'selected', configDir: '/unused', assertCurrent: () => {}, readState: async () => ({ authenticated: true }),
          readCodexModelEfforts: (id: string) => id === model && supported !== undefined ? accountEfforts : undefined,
        };
        release = registerSessionSubscriptionAccount(session, account);
        if (route === 'engine') {
          unbind = bindNativePoolSessionExecution(session, { providerId, connectionId: 'openai', account, assertCurrent: () => {} });
        }
        headers['thread-id'] = 'parent';
      }
      if (pool || route !== 'direct') setSessionProvider(session, providerId);
      if (route !== 'direct') {
        const otherPool = providerId === 'openai' ? namedPool : 'openai';
        const child = route === 'smart' ? providerId : otherPool;
        host.registerComposed(session, 'parent', 'PRODUCT_PROMPT', {
          smartSubagentRoutes: withParentReasoningEffort([{ providerId: child, catalogModel: model }], 'persistent'),
        });
        headers['thread-id'] = 'child';
        headers['x-openai-subagent'] = 'collab_spawn';
        headers['x-codex-parent-thread-id'] = 'parent';
      } else if (pool) {
        host.registerComposed(session, 'parent', 'PRODUCT_PROMPT');
      }
      const ctx = { reqId: 1, method: 'POST', url: '/responses', headers, upstreamBase: 'https://chatgpt.com/backend-api/codex' };
      let body: unknown = { model, input: [], reasoning: { effort: native, context: 'all_turns' } };
      for (const transform of mockState.createAnthropicCompatProxy.mock.calls[0][0].transformRequest) {
        body = transform(body, ctx) ?? body;
      }
      expect(body).toHaveProperty('reasoning', { context: 'all_turns', ...(expected ? { effort: expected } : {}) });
    } finally {
      unbind?.();
      release?.();
      host.unregister(session);
      clearSessionProvider(session);
      setDiscoveredCodexModels([]);
      setSubscriptionPoolProviders([]);
    }
  });

  it('reconciles a saved Responses effort on every catalog refresh without borrowing another route', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const provider = (id: string, efforts: readonly ('high' | 'max')[]) => buildUserProvider({
      id, name: 'Fixture', runtimes: {
        codex: { baseUrl: 'https://fixture.example/v1', wireProtocol: 'openai-responses', models: [{
          id: 'same-model', name: 'Same model', reasoning: true, reasoningEfforts: [...efforts],
        }] },
      },
    });
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed('effort-session', 'effort-thread', '');
    setSessionProvider('effort-session', 'selected-route');
    try {
      await host.ensureCodexProxyReady();
      const original = { model: 'same-model', input: [], reasoning: { effort: 'max', summary: 'auto' } };
      for (const efforts of [['high', 'max'], ['high'], [], ['high', 'max']] as const) {
        setCustomProviders([provider('other-route', ['high', 'max']), provider('selected-route', efforts)]);
        let current: unknown = original;
        for (const transform of mockState.createAnthropicCompatProxy.mock.calls[0][0].transformRequest) {
          const next = transform(current, { method: 'POST', url: '/responses', headers: { 'thread-id': 'effort-thread' } });
          if (next !== null && next !== undefined) current = next;
        }
        expect(current).toHaveProperty('reasoning.summary', 'auto');
        if (!efforts.length) expect(current).not.toHaveProperty('reasoning.effort');
        else expect(current).toHaveProperty('reasoning.effort', efforts[efforts.length - 1]);
        expect(original.reasoning.effort).toBe('max');
      }
    } finally {
      clearSessionProvider('effort-session');
      setCustomProviders([]);
    }
  });

  it.each([
    ['env-key', null, 'xd'],
    ['oauth-bearer', null, 'openai'],
    ['env-key', 'openai', 'xd'],
    ['env-key', null, 'oauth-fixture'],
  ] as const)('uses effective capabilities for %s / session %s / destination %s', async (auth, selected, destination) => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const catalog = structuredClone(BUNDLED_CATALOG);
    const oauth = structuredClone(catalog.providers.find(p => p.id === 'xai')!);
    delete catalog.modelRegistry;
    oauth.id = 'oauth-fixture';
    if (destination === 'oauth-fixture') catalog.providers.unshift(oauth);
    const modelId = destination === 'oauth-fixture' ? 'xai/effort-fixture' : 'gpt-5.6-sol';
    for (const provider of catalog.providers.filter(p => ['xd', 'openai', 'oauth-fixture'].includes(p.id))) {
      const template = provider.models.codex![0];
      const id = destination === 'oauth-fixture' && provider.id !== destination ? 'gpt-5.6-sol' : modelId;
      provider.models.codex = [{ ...template, id, efforts: ['high', 'max'], defaultEffort: 'high' }];
    }
    const target = catalog.providers.find(p => p.id === destination)!.models.codex![0];
    host.setCodexProxyAuthInjection(auth);
    host.registerComposed('implicit-effort-session', 'implicit-effort-thread', '');
    if (selected) setSessionProvider('implicit-effort-session', selected);
    else clearSessionProvider('implicit-effort-session');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    try {
      await host.ensureCodexProxyReady();
      const original = { model: modelId, input: [], reasoning: { effort: 'max', summary: 'auto' } };
      for (const efforts of [['high'], [], null, ['high', 'max']] as const) {
        if (efforts === null && destination === 'oauth-fixture') continue;
        target.efforts = [...(efforts ?? [])];
        catalog.providers.find(p => p.id === destination)!.models.codex = efforts === null ? [] : [target];
        setActiveCatalog(structuredClone(catalog));
        const activeCatalog = await import('../active-catalog.js');
        activeCatalog.setDiscoveredCodexModels(catalog.providers.find(p => p.id === 'openai')!.models.codex!);
        activeCatalog.setXdGatewayModels(catalog.providers.find(p => p.id === 'xd')!.models.codex!.map(m => ({
          id: m.id, name: m.name, efforts: m.efforts, agents: ['codex'],
        })));
        const active = activeCatalog.getActiveCatalog();
        expect(active.providers.find(p => p.id === destination)?.models.codex?.find(m => m.id === modelId)?.efforts).toEqual(efforts === null ? undefined : [...efforts]);
        let current: unknown = original;
        for (const transform of mockState.createAnthropicCompatProxy.mock.calls[0][0].transformRequest) {
          current = transform(current, { method: 'POST', url: '/responses', headers: { 'thread-id': 'implicit-effort-thread' } }) ?? current;
        }
        expect(current).toHaveProperty('reasoning.summary', 'auto');
        if (efforts?.length) expect(current).toHaveProperty('reasoning.effort', efforts.at(-1));
        else expect(current).not.toHaveProperty('reasoning.effort');
        expect(original.reasoning.effort).toBe('max');
      }
    } finally {
      clearSessionProvider('implicit-effort-session');
      const activeCatalog = await import('../active-catalog.js');
      activeCatalog.setDiscoveredCodexModels([]);
      activeCatalog.setXdGatewayModels([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('registers and unregisters composed prompt text by session id', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    host.registerComposed('session-1', 'thread-1', 'PRODUCT_PROMPT');
    expect(mockState.capturedRegistry?.get('thread-1')).toBe('PRODUCT_PROMPT');

    host.unregister('session-1');
    expect(mockState.capturedRegistry?.get('thread-1')).toBeUndefined();
  });

  it('routes Guardian reviewer models per parent session without crossing providers', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    setCustomProviders([
      buildUserProvider({
        id: 'independent-chatgpt-account',
        name: 'Independent ChatGPT account',
        auth: { method: 'oauth', native: 'codex' },
        runtimes: {
          codex: {
            baseUrl: 'https://api.openai.com/v1',
            wireProtocol: 'openai-responses',
            models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
          },
        },
      }),
    ]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');

    host.registerReviewerRouteContext('session-xd-review', 'thread-xd-parent', 'deepseek/deepseek-v4');
    host.registerReviewerRouteContext('session-openai-review', 'thread-openai-parent', 'gpt-5.5');
    host.registerReviewerRouteContext(
      'session-independent-openai-review',
      'thread-independent-openai-parent',
      'gpt-5.5',
    );
    setSessionProvider('session-xd-review', 'xd');
    setSessionProvider('session-openai-review', 'openai');
    setSessionProvider('session-independent-openai-review', 'independent-chatgpt-account');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const reviewerTransform = transforms[3];
    if (!reviewerTransform) throw new Error('expected Guardian reviewer transform');
    const body = { model: 'codex-auto-review', input: [{ role: 'user', content: 'review' }] };
    const guardianHeaders = (parentThreadId: string) => ({
      'thread-id': `guardian-child-${parentThreadId}`,
      'x-openai-subagent': 'guardian',
      'x-codex-parent-thread-id': parentThreadId,
    });

    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('thread-xd-parent'),
    })).toEqual({ ...body, model: 'deepseek/deepseek-v4' });
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('thread-openai-parent'),
    })).toBeNull();
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('thread-independent-openai-parent'),
    })).toBeNull();
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: {
        ...guardianHeaders('thread-xd-parent'),
        'x-openai-subagent': 'review',
      },
    })).toBeNull();
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('missing-parent'),
    })).toBeNull();

    host.registerReviewerRouteContext('session-xd-review', 'thread-xd-parent', 'qwen/qwen3-coder');
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('thread-xd-parent'),
    })).toEqual({ ...body, model: 'qwen/qwen3-coder' });

    host.unregister('session-xd-review');
    expect(reviewerTransform(body, {
      method: 'POST',
      url: '/responses',
      headers: guardianHeaders('thread-xd-parent'),
    })).toBeNull();

    clearSessionProvider('session-xd-review');
    clearSessionProvider('session-openai-review');
    clearSessionProvider('session-independent-openai-review');
    setCustomProviders([]);
  });

  it('keeps Guardian transforms aligned with a control-plane proxy frozen auth mode', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    host.setCodexProxyAuthInjection('env-key');
    host.registerReviewerRouteContext(
      'session-frozen-review',
      'thread-frozen-parent',
      'unscoped-provider-model',
    );

    await host.ensureCodexControlPlaneProxyReady('oauth-bearer');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const reviewerTransform = transforms[3];
    if (!reviewerTransform) throw new Error('expected Guardian reviewer transform');
    expect(reviewerTransform(
      { model: 'codex-auto-review', input: [] },
      {
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'guardian-child-frozen',
          'x-openai-subagent': 'guardian',
          'x-codex-parent-thread-id': 'thread-frozen-parent',
        },
      },
    )).toBeNull();
  });

  it('keeps custom-context Host generations isolated when the superseded proxy retires', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } =
      await import('../codex-custom-provider-route.js');
    const snapshotFor = (baseUrl: string) => {
      const catalog = {
        ...BUNDLED_CATALOG,
        providers: [
          ...BUNDLED_CATALOG.providers,
          buildUserProvider({
            id: 'scoped-custom-context-provider',
            name: 'Scoped Custom Context Provider',
            runtimes: {
              codex: {
                baseUrl,
                wireProtocol: 'openai-responses',
                supportsImageGeneration: true,
                models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }],
              },
            },
          }),
        ],
      };
      return { catalog, route: deriveCodexCustomProviderRoutes(catalog)[0]! };
    };
    const first = snapshotFor('https://first-context.example/v1');
    const second = snapshotFor('https://second-context.example/v1');
    const firstRoute = first.route;
    const secondRoute = second.route;
    const firstDispose = vi.fn(async () => undefined);
    const secondDispose = vi.fn(async () => undefined);
    mockState.createAnthropicCompatProxy
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41001', dispose: firstDispose })
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41002', dispose: secondDispose });
    setCustomProviderKeyReader(() => 'scoped-provider-key');
    setActiveCatalog(second.catalog);
    host.setCodexAppliedCustomProviderRoutes([secondRoute]);

    try {
      await host.ensureCodexCustomContextProxyReady('context-host:1', 'provider-oauth', [firstRoute]);
      await host.ensureCodexCustomContextProxyReady('context-host:2', 'provider-oauth', [secondRoute]);

      expect(host.getCodexCustomContextProxyEndpoint('context-host:1')).toBe(
        'http://127.0.0.1:41001',
      );
      expect(host.getCodexCustomContextProxyEndpoint('context-host:2')).toBe(
        'http://127.0.0.1:41002',
      );
      const firstRoutingTransform = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]
        ?.routingTransform;
      const secondRoutingTransform = mockState.createAnthropicCompatProxy.mock.calls[1]?.[0]
        ?.routingTransform;
      if (!firstRoutingTransform || !secondRoutingTransform) {
        throw new Error('expected scoped routing transforms');
      }
      const request = { model: 'gpt-5.6-sol', input: [] };
      const requestContext = {
        reqId: 1,
        method: 'POST',
        url: `/_cindy/custom-provider/${firstRoute.routeId}/responses`,
        headers: {},
      };
      await expect(Promise.resolve(firstRoutingTransform(request, requestContext))).resolves.toEqual(
        expect.objectContaining({ upstreamOverride: 'https://first-context.example/v1' }),
      );
      await expect(Promise.resolve(secondRoutingTransform(request, requestContext))).resolves.toEqual(
        expect.objectContaining({ upstreamOverride: 'https://second-context.example/v1' }),
      );

      await host.releaseCodexCustomContextProxy('context-host:1');
      expect(firstDispose).toHaveBeenCalledOnce();
      expect(host.isCodexCustomContextProxyHandleReady('context-host:1')).toBe(false);
      expect(host.isCodexCustomContextProxyHandleReady('context-host:2')).toBe(true);
    } finally {
      await host.releaseCodexCustomContextProxy('context-host:1');
      await host.releaseCodexCustomContextProxy('context-host:2');
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
    expect(secondDispose).toHaveBeenCalledOnce();
  });

  it('binds headerless custom requests to the scoped guest and checks live model grants', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders, getActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { registerGuestProviderRoute, resetGuestProviderRoutesForTest } = await import('../guest-provider-route-store.js');
    const providerId = 'guest-scope-provider';
    setCustomProviders([buildUserProvider({ id: providerId, name: 'Shared', runtimes: { codex: {
      baseUrl: 'https://guest-scope.example/v1', wireProtocol: 'openai-responses', supportsImageGeneration: true,
      models: [{ id: 'allowed', name: 'Allowed' }, { id: 'private', name: 'Private' }],
    } } })]);
    const routes = deriveCodexCustomProviderRoutes(getActiveCatalog()).filter(route => route.providerId === providerId);
    const first = registerGuestProviderRoute('member-a-session', providerId, model => model === 'allowed', () => true);
    let secondAllowed = true;
    const second = registerGuestProviderRoute('member-b-session', providerId, () => secondAllowed, () => false);
    host.registerComposed('member-b-session', 'member-b-thread', 'prompt');
    setCustomProviderKeyReader(() => 'shared-provider-key');
    mockState.createAnthropicCompatProxy
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41001', dispose: vi.fn(async () => undefined) })
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41002', dispose: vi.fn(async () => undefined) });
    try {
      await host.ensureCodexCustomContextProxyReady('member-a-proxy', 'env-key', routes, providerId, 'member-a-session');
      await host.ensureCodexCustomContextProxyReady('member-b-proxy', 'env-key', routes, providerId, 'member-b-session');
      const request = async (index: number, model: string, headers: Record<string, string> = {}) => {
        const decision = await mockState.createAnthropicCompatProxy.mock.calls[index]![0].routingTransform({ model }, {
          reqId: 1, method: 'POST', url: `/_cindy/custom-provider/${routes[0]!.routeId}/responses`, headers,
        });
        return decision?.localHandler ? (await runLocalRefusal(decision)).status : decision?.upstreamOverride;
      };
      expect(await request(1, 'private')).toBe('https://guest-scope.example/v1');
      expect(await request(0, 'allowed')).toBe('https://guest-scope.example/v1');
      expect(await request(0, 'private')).toBe(403);
      expect(await request(0, 'private', { 'thread-id': 'member-b-thread' })).toBe(403);
      secondAllowed = false;
      expect(await request(1, 'private')).toBe(403);
      expect(await request(0, 'allowed')).toBe('https://guest-scope.example/v1');
      secondAllowed = true;
      second.release();
      expect(await request(1, 'private')).toBe(403);
    } finally {
      await host.releaseCodexCustomContextProxy('member-a-proxy');
      await host.releaseCodexCustomContextProxy('member-b-proxy');
      first.release(); second.release();
      host.unregister('member-b-session');
      resetGuestProviderRoutesForTest();
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
    }
  });

  it('keeps Gateway provider search tools out of Guardian review requests', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gw-key');
    host.registerReviewerRouteContext(
      'session-gateway-review',
      'thread-gateway-parent',
      'gpt-5.6-sol',
    );
    setSessionProvider('session-gateway-review', 'xd');

    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'guardian-child-gateway',
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': 'thread-gateway-parent',
      },
    };
    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'codex-auto-review',
      tools: [
        { type: 'function', name: 'shell' },
        { type: 'web_search' },
      ],
      input: [{ role: 'user', content: 'review this action' }],
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toMatchObject({
      model: 'gpt-5.6-sol',
      tools: [{ type: 'function', name: 'shell' }],
    });

    host.setCodexProxyGatewayKeyReader(() => null);
    clearSessionProvider('session-gateway-review');
  });

  it('applies provider compatibility and routing to a Guardian child via its parent thread', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { setProviderOAuthTokenReader } = await import('../provider-route.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerReviewerRouteContext('session-xai-review', 'thread-xai-parent', 'xai/grok-4.5');
    setSessionProvider('session-xai-review', 'xai');
    setProviderOAuthTokenReader((providerId) => (providerId === 'xai' ? 'xai-review-token' : null));

    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'guardian-child-xai',
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': 'thread-xai-parent',
      },
    };
    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const rawGuardianBody = {
      model: 'codex-auto-review',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'shell' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        { type: 'web_search' },
        { type: 'x_search' },
      ],
      input: [{ role: 'user', content: 'review this action' }],
    };
    let current: unknown = rawGuardianBody;
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toMatchObject({ model: 'grok-4.5' });
    expect((current as { tools?: Array<{ type?: string; name?: string }> }).tools)
      .toEqual([{ type: 'function', name: 'shell' }]);

    const routingTransform = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.routingTransform;
    if (!routingTransform) throw new Error('expected routing transform');
    await expect(Promise.resolve(routingTransform(rawGuardianBody, ctx))).resolves.toEqual({
      upstreamOverride: 'https://api.x.ai/v1',
      headerOverride: { authorization: 'Bearer xai-review-token', 'accept-encoding': 'identity' },
      headerDelete: ['chatgpt-account-id', 'openai-beta', 'originator', 'session_id'],
    });

    clearSessionProvider('session-xai-review');
    setProviderOAuthTokenReader(() => null);
  });

  it('passes the parent session model into a Guardian request handled by the Chat bridge', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'guardian-chat-provider',
        name: 'Guardian Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://chat-provider.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'deepseek-v4', name: 'DeepSeek V4' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'chat-provider-key');
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.registerReviewerRouteContext(
      'session-chat-review',
      'thread-chat-parent',
      'deepseek-v4',
    );
    setSessionProvider('session-chat-review', 'guardian-chat-provider');

    const rawGuardianBody = {
      model: 'codex-auto-review',
      tools: [
        { type: 'function', name: 'shell' },
        { type: 'web_search' },
        { type: 'x_search' },
      ],
      input: [{ role: 'user', content: 'review this action' }],
    };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'guardian-child-chat',
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': 'thread-chat-parent',
      },
    };
    const decision = await Promise.resolve(
      host.createModelRoutingTransform()(rawGuardianBody, ctx),
    );
    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    if (!decision?.localHandler) throw new Error('expected Chat bridge local handler');

    const res = {} as never;
    await decision.localHandler({
      rawBody: Buffer.from(JSON.stringify(rawGuardianBody)),
      parsedBody: rawGuardianBody,
      ctx,
      res,
    });
    const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
      | { handle: ReturnType<typeof vi.fn> }
      | undefined;
    expect(bridge?.handle).toHaveBeenCalledWith({
      parsedBody: {
        ...rawGuardianBody,
        model: 'deepseek-v4',
        tools: [{ type: 'function', name: 'shell' }],
      },
      requestHeaders: ctx.headers,
      res,
    });

    clearSessionProvider('session-chat-review');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it('drops Responses-native search tools before forwarding an ordinary Chat bridge turn', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'qwen-chat-provider',
        name: 'Qwen Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://chat-provider.example/v1',
            wireProtocol: 'openai-chat',
            models: [{ id: 'qwen3.8-max', name: 'Qwen 3.8 Max' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'chat-provider-key');
    host.registerComposed('session-qwen-chat', 'thread-qwen-chat', 'PRODUCT_PROMPT');
    setSessionProvider('session-qwen-chat', 'qwen-chat-provider');

    const parsedBody = {
      model: 'qwen3.8-max',
      tools: [{ type: 'function', name: 'shell' }, { type: 'web_search' }],
      input: [{ role: 'user', content: 'hello' }],
    };
    const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-qwen-chat' } };
    const decision = await Promise.resolve(host.createModelRoutingTransform()(parsedBody, ctx));
    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    if (!decision?.localHandler) throw new Error('expected Chat bridge local handler');

    const res = {} as never;
    await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(parsedBody)), parsedBody, ctx, res });
    const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
      | { handle: ReturnType<typeof vi.fn> }
      | undefined;
    expect(bridge?.handle).toHaveBeenCalledWith({
      parsedBody: {
        ...parsedBody,
        instructions: 'PRODUCT_PROMPT',
        tools: [{ type: 'function', name: 'shell' }],
      },
      requestHeaders: ctx.headers,
      res,
    });

    clearSessionProvider('session-qwen-chat');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it('sends a bundled Gemini Helium image request through the native Gemini adapter', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const presets = BUNDLED_CATALOG.presets ?? [];
    const preset = presets.find(candidate => candidate.id === 'google-gemini-api')!;
    const runtime = preset.runtimes.codex!;
    setCustomProviders([buildUserProvider({
      id: 'gemini-helium-provider',
      name: 'Gemini Helium Provider',
      runtimes: { codex: {
        baseUrl: runtime.baseUrl,
        wireProtocol: runtime.wireProtocol,
        catalogPresetId: preset.id,
        models: [{ id: 'gemini-helium', name: 'Gemini Helium' }],
      } },
    }, { presets })]);
    setCustomProviderKeyReader(() => 'fixture-gemini-key');
    host.registerComposed('session-gemini-helium', 'thread-gemini-helium', 'PRODUCT_PROMPT');
    setSessionProvider('session-gemini-helium', 'gemini-helium-provider');
    const input = [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,eA==' }] }];
    const body = { model: 'gemini-helium', input };
    const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-gemini-helium' } };
    try {
      const decision = await host.createModelRoutingTransform()(body, ctx);
      if (!decision?.localHandler) throw new Error('expected native Gemini local handler');
      await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: {} as never });
      expect(mockState.createPiProviderFetch).toHaveBeenLastCalledWith(expect.objectContaining({
        upstream: 'https://generativelanguage.googleapis.com/v1beta',
        row: expect.objectContaining({
          id: 'gemini-helium',
          supportsImageInput: true,
          execution: expect.objectContaining({ pi: expect.objectContaining({ api: 'google-generative-ai' }) }),
        }),
      }));
      expect(mockState.handlePiProviderRequest).toHaveBeenLastCalledWith(
        expect.any(Function), expect.objectContaining({ model: 'gemini-helium', input }), expect.anything(),
      );
    } finally {
      clearSessionProvider('session-gemini-helium');
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
    }
  });

  it('resets a removed search tool choice for Gemini Chat bridge turns', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'gemini-chat-provider',
        name: 'Gemini Chat Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
            wireProtocol: 'openai-chat',
            models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'gemini-chat-key');
    host.registerComposed('session-gemini-chat', 'thread-gemini-chat', 'PRODUCT_PROMPT');
    setSessionProvider('session-gemini-chat', 'gemini-chat-provider');

    const parsedBody = {
      model: 'gemini-2.5-pro',
      tools: [{ type: 'function', name: 'shell' }, { type: 'web_search' }],
      tool_choice: { type: 'web_search' },
      parallel_tool_calls: true,
      input: [{ role: 'user', content: 'hello' }],
    };
    const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-gemini-chat' } };
    const decision = await Promise.resolve(host.createModelRoutingTransform()(parsedBody, ctx));
    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    if (!decision?.localHandler) throw new Error('expected Gemini Chat bridge local handler');

    const res = {} as never;
    await decision.localHandler({ rawBody: Buffer.from(JSON.stringify(parsedBody)), parsedBody, ctx, res });
    const bridge = mockState.createResponsesChatHandler.mock.results.at(-1)?.value as
      | { handle: ReturnType<typeof vi.fn> }
      | undefined;
    expect(bridge?.handle).toHaveBeenCalledWith({
      parsedBody: {
        ...parsedBody,
        instructions: 'PRODUCT_PROMPT',
        tools: [{ type: 'function', name: 'shell' }],
        tool_choice: 'auto',
      },
      requestHeaders: ctx.headers,
      res,
    });

    clearSessionProvider('session-gemini-chat');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it('passes the parent session model into a Guardian request handled by the Anthropic bridge', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'guardian-anthropic-provider',
        name: 'Guardian Anthropic Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://anthropic-provider.example',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'anthropic-provider-key');
    host.setCodexProxyAuthInjection('env-key');
    host.registerReviewerRouteContext(
      'session-anthropic-review',
      'thread-anthropic-parent',
      'claude-sonnet-4-6',
    );
    setSessionProvider('session-anthropic-review', 'guardian-anthropic-provider');

    const rawGuardianBody = {
      model: 'codex-auto-review',
      tools: [
        { type: 'function', name: 'shell' },
        { type: 'web_search' },
        { type: 'x_search' },
      ],
      input: [{ role: 'user', content: 'review this action' }],
    };
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/responses',
      headers: {
        'thread-id': 'guardian-child-anthropic',
        'x-openai-subagent': 'guardian',
        'x-codex-parent-thread-id': 'thread-anthropic-parent',
      },
    };
    const decision = await Promise.resolve(
      host.createModelRoutingTransform()(rawGuardianBody, ctx),
    );
    expect(decision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
    if (!decision?.localHandler) throw new Error('expected Anthropic bridge local handler');

    const res = {} as never;
    await decision.localHandler({
      rawBody: Buffer.from(JSON.stringify(rawGuardianBody)),
      parsedBody: rawGuardianBody,
      ctx,
      res,
    });
    const bridge = mockState.createResponsesAnthropicHandler.mock.results.at(-1)?.value as
      | { handle: ReturnType<typeof vi.fn> }
      | undefined;
    expect(bridge?.handle).toHaveBeenCalledWith({
      parsedBody: {
        ...rawGuardianBody,
        model: 'claude-sonnet-4-6',
        tools: [{ type: 'function', name: 'shell' }],
      },
      ctx,
      res,
    });

    clearSessionProvider('session-anthropic-review');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
  });

  it.each([
    { frozen: 'oauth-bearer' as const, global: 'env-key' as const, search: false },
    { frozen: 'env-key' as const, global: 'oauth-bearer' as const, search: true },
  ])('uses frozen $frozen auth for native search despite global $global auth', async ({ frozen, global, search }) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    host.setCodexProxyAuthInjection(global);
    await host.ensureCodexControlPlaneProxyReady(frozen);
    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const input = [{ role: 'user', content: 'First message?' }];
    const tools = [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }];
    let current: unknown = { model: 'gpt-5.6-luna', input, tools };
    const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'frozen-search-thread' } };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }
    expect(current).toMatchObject({ input, tools: search ? [...tools, { type: 'web_search' }] : tools });
    expect((current as { tools: unknown[] }).tools).toHaveLength(search ? 2 : 1);
  });

  it('restores native web_search for Gateway GPT-5.6 when Codex omitted the declaration', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-gateway-search', 'thread-gateway-search', 'PRODUCT_PROMPT');
    setSessionProvider('session-gateway-search', 'xd');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'gpt-5.6-sol',
      tools: [{ type: 'function', name: 'read_file' }],
    };
    const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-gateway-search' } };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'gpt-5.6-sol',
      tools: [
        { type: 'function', name: 'read_file' },
        { type: 'web_search' },
      ],
    });

    clearSessionProvider('session-gateway-search');
    current = { model: 'codex/gpt-5.6-sol' };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }
    expect(current).toEqual({
      model: 'codex/gpt-5.6-sol',
      tools: [{ type: 'web_search' }],
    });

    current = {
      model: 'codex/gpt-5.6-sol',
      tools: [{ type: 'web_search', external_web_access: false }],
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }
    expect(current).toEqual({
      model: 'codex/gpt-5.6-sol',
      tools: [{ type: 'web_search', external_web_access: false }],
    });
  });

  it.each(['search', 'open_page', 'find_in_page'])(
    'replays GPT-6.1 Sol %s history with native web_search on the Gateway route only',
    async (actionType) => {
      const host = await freshCodexProxyHost();
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const input = [
        { type: 'web_search_call', status: 'completed', action: { type: actionType } },
        { role: 'user', content: 'Continue' },
      ];
      const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'search-history-thread' } };
      const apply = (request: unknown): unknown => {
        let current = request;
        for (const transform of transforms) {
          const next = transform(current, ctx);
          if (next !== null && next !== undefined) current = next;
        }
        return current;
      };

      expect(apply({ model: 'openai-codex/gpt-6.1-sol', input, tools: [{ type: 'function', name: 'read_file' }] }))
        .toMatchObject({ input, tools: [{ type: 'function', name: 'read_file' }, { type: 'web_search' }] });
      expect(apply({ model: 'openai-codex/gpt-6.1-sol', input, tools: [{ type: 'web_search', external_web_access: false }] }))
        .toMatchObject({ input, tools: [{ type: 'web_search', external_web_access: false }] });
      expect(apply({ model: 'openai-codex/gpt-6.1-sol', input: [{ role: 'user', content: 'Hello' }] }))
        .not.toHaveProperty('tools');
      for (const status of ['in_progress', 'failed']) {
        expect(apply({
          model: 'openai-codex/gpt-6.1-sol',
          input: [{ type: 'web_search_call', status, action: { type: actionType } }],
        })).not.toHaveProperty('tools');
      }
      expect(apply({ model: 'openai-codex/gpt-6.1-luna', input })).not.toHaveProperty('tools');
    },
  );

  it('does not add GPT-6.1 search declaration to the subscription OAuth route', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexControlPlaneProxyReady('oauth-bearer');
    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'gpt-6.1-sol',
      input: [{ type: 'web_search_call', status: 'completed', action: { type: 'search' } }],
    };
    const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'oauth-search-history-thread' } };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }
    expect(current).not.toHaveProperty('tools');
  });

  it('keeps the codex/ budget prefix on the wire for an explicit Gateway session (no silent tier rewrite)', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const catalog = structuredClone(BUNDLED_CATALOG);
    const xd = catalog.providers.find((provider) => provider.id === 'xd');
    if (!xd) throw new Error('expected bundled XD provider');
    xd.models = {
      ...xd.models,
      codex: [{ id: 'codex/gpt-5.6-sol', name: 'GPT-5.6-Sol', contextWindow: 372_000, efforts: [], defaultEffort: null }],
    };
    setActiveCatalog(catalog);
    await host.ensureCodexProxyReady();
    host.registerComposed('session-budget-wire', 'thread-budget-wire', 'PRODUCT_PROMPT');
    setSessionProvider('session-budget-wire', 'xd');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = { model: 'codex/gpt-5.6-sol', input: [] };
      const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-budget-wire' } };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      expect(current).toMatchObject({ model: 'codex/gpt-5.6-sol' });

      host.setCodexProxyAuthInjection('oauth-bearer');
      host.setCodexProxyGatewayKeyReader(() => 'gw-key');
      const routing = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'codex/gpt-5.6-sol', input: [] },
        {
          reqId: 2,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-budget-wire' },
        },
      ));
      expect(routing).toEqual({ headerOverride: { authorization: 'Bearer gw-key' } });
    } finally {
      host.unregister('session-budget-wire');
      clearSessionProvider('session-budget-wire');
      host.setCodexProxyGatewayKeyReader(() => null);
      host.clearCodexProxyAuthInjection();
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('applies the inherited Gateway route on the first collab_spawn transform pass', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    setXdGatewayModels([{ id: 'codex/gpt-5.6-sol', name: 'Fixture', agents: ['codex'], efforts: ['max'] }]);
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => 'gateway-subagent-key');
    host.registerComposed(
      'session-openai-parent',
      'thread-openai-parent',
      'PRODUCT_PROMPT',
      {
        subagentRoute: {
          providerId: 'xd',
          catalogModel: 'codex/gpt-5.6-sol',
          reasoningEffort: 'max',
        },
      },
    );
    setSessionProvider('session-openai-parent', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = { model: 'gpt-5.6-sol' };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': 'thread-gateway-child-first-request',
          'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'thread-openai-parent',
        },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      expect(current).toEqual({
        model: 'codex/gpt-5.6-sol',
        reasoning: { effort: 'max' },
        tools: [{ type: 'web_search' }],
      });
    } finally {
      host.unregister('session-openai-parent');
      clearSessionProvider('session-openai-parent');
      host.setCodexProxyGatewayKeyReader(() => null);
      setXdGatewayModels([]);
    }
  });

  it('does not add Gateway native search to non-Gateway GPT-5.6 sessions', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-subscription-search', 'thread-subscription-search', 'PRODUCT_PROMPT');
    setSessionProvider('session-subscription-search', 'openai');
    host.setCodexProxyAuthInjection('oauth-bearer');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const routingTransform = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.routingTransform;
    const original = { model: 'gpt-5.6-sol' };
    let current: unknown = original;
    const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-subscription-search' } };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual(original);
    await expect(Promise.resolve(routingTransform(current, ctx))).resolves.toMatchObject({
      upstreamOverride: 'https://chatgpt.com/backend-api/codex',
      transformRequestBody: expect.any(Function),
      dispatchGenerationValid: expect.any(Function),
    });
    host.clearCodexProxyAuthInjection();
    clearSessionProvider('session-subscription-search');
  });

  it('does not add native search when an OAuth Gateway session resolves to passthrough', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-gateway-passthrough', 'thread-gateway-passthrough', 'PRODUCT_PROMPT');
    setSessionProvider('session-gateway-passthrough', 'xd');
    host.setCodexProxyAuthInjection('oauth-bearer');
    host.setCodexProxyGatewayKeyReader(() => null);

    const proxyOptions = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
    const transforms = proxyOptions?.transformRequest ?? [];
    const routingTransform = proxyOptions?.routingTransform;
    const original = { model: 'gpt-5.6-sol' };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-gateway-passthrough' },
    };
    let transformed: unknown = original;
    for (const transform of transforms) {
      const next = transform(transformed, ctx);
      if (next !== null && next !== undefined) transformed = next;
    }

    expect(transformed).toEqual(original);
    expect(routingTransform(original, ctx)).toEqual({
      upstreamOverride: 'https://chatgpt.com/backend-api/codex',
    });

    host.clearCodexProxyAuthInjection();
    host.setCodexProxyGatewayKeyReader(() => null);
    clearSessionProvider('session-gateway-passthrough');
  });

  it.each([false, true])('removes unsupported search on the effective MiMo Pro Responses route (frozen=%s)', async frozen => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders, getActiveCatalog } = await import('../active-catalog.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const provider = buildUserProvider({ id: 'mimo-fixture', name: 'MiMo fixture', runtimes: {
      codex: { baseUrl: 'https://api.xiaomimimo.com/v1', wireProtocol: 'openai-chat', supportsImageGeneration: true,
        models: [{ id: 'mimo-v2.6-pro', name: 'MiMo Pro' }] },
    } });
    provider.models.codex![0] = { ...provider.models.codex![0]!, api: 'openai-responses',
      route: { baseUrl: 'https://api.xiaomimimo.com/v1', wireProtocol: 'openai-responses' } };
    setCustomProviders([provider]);
    setCustomProviderKeyReader(() => 'fixture-key');
    const routes = deriveCodexCustomProviderRoutes(getActiveCatalog()).filter(route => route.providerId === provider.id);
    expect(routes).toHaveLength(1);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    if (frozen) await host.ensureCodexCustomContextProxyReady('mimo-frozen', 'env-key', routes);
    else await host.ensureCodexProxyReady();
    host.registerComposed('mimo-search-session', 'mimo-search-thread', '');
    setSessionProvider('mimo-search-session', 'mimo-fixture');
    try {
      const proxy = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      const body = { model: 'mimo-v2.6-pro', input: [{ role: 'user', content: 'hello' }],
        tools: [{ type: 'web_search' }, { type: 'function', name: 'read_file' }] };
      const ctx = { method: 'POST', url: frozen ? `/_cindy/custom-provider/${routes[0]!.routeId}/responses` : '/responses',
        headers: { 'thread-id': 'mimo-search-thread' } };
      const decision = await proxy.routingTransform(body, ctx);
      expect(decision).not.toHaveProperty('localHandler');
      expect(decision.upstreamOverride).toContain('api.xiaomimimo.com');
      let current: unknown = body;
      for (const transform of proxy.transformRequest) {
        current = transform(current, { ...ctx, upstreamBase: decision.upstreamOverride }) ?? current;
      }
      expect(current).toMatchObject({ input: body.input, tools: [{ type: 'function', name: 'read_file' }] });
      expect(body.tools).toHaveLength(2);
    } finally {
      clearSessionProvider('mimo-search-session');
      host.unregister('mimo-search-session');
      if (frozen) await host.releaseCodexCustomContextProxy('mimo-frozen');
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
    }
  });

  it('normalizes xAI Codex Responses body before forwarding requests', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai', 'thread-xai', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai', 'xai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'xai/grok-4.3',
      instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'read_file' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'close_agent' }] },
        { type: 'image_generation' },
        {
          type: 'web_search',
          external_web_access: true,
          index_gated_web_access: true,
          search_context_size: 'medium',
          user_location: { type: 'approximate', country: 'US' },
          filters: { allowed_domains: ['docs.x.ai'] },
          enable_image_search: true,
        },
      ],
      input: [
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'gAAA' },
        { type: 'reasoning', id: 'rs_empty' },
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
        {
          type: 'custom_tool_call',
          id: 'ctc_1',
          status: 'completed',
          call_id: 'call_exec_1',
          name: 'exec',
          input: 'console.log(1)',
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'call_exec_1',
          output: [
            { type: 'input_text', text: 'Script completed' },
            { type: 'input_text', text: 'ok' },
          ],
        },
        {
          type: 'function_call_output',
          call_id: 'call_wait_1',
          output: [{ type: 'input_text', text: '{"done":true}' }],
        },
        {
          type: 'function_call',
          call_id: 'call_invalid_args_1',
          name: 'legacy_tool',
          arguments: 'raw legacy input',
        },
        {
          type: 'function_call',
          call_id: 'call_valid_args_1',
          name: 'structured_tool',
          arguments: '{"path":"README.md"}',
        },
        { role: 'user', content: 'hello' },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-xai' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'grok-4.3',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'read_file' },
        { type: 'function', name: 'multi_agent_v1__close_agent' },
        { type: 'web_search', filters: { allowed_domains: ['docs.x.ai'] }, enable_image_search: true, user_location: { type: 'approximate', country: 'US' } },
        { type: 'x_search' },
      ],
      input: [
        { type: 'message', role: 'system', content: 'BASE_PROMPT\n\nPRODUCT_PROMPT' },
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAA' },
        {
          type: 'function_call',
          id: 'fc_1',
          name: 'exec',
          arguments: '{"input":"console.log(1)"}',
          call_id: 'call_exec_1',
        },
        {
          type: 'function_call_output',
          call_id: 'call_exec_1',
          output: 'Script completed\nok',
        },
        {
          type: 'function_call_output',
          call_id: 'call_wait_1',
          output: '{"done":true}',
        },
        {
          type: 'function_call',
          call_id: 'call_invalid_args_1',
          name: 'legacy_tool',
          arguments: '{"input":"raw legacy input"}',
        },
        {
          type: 'function_call',
          call_id: 'call_valid_args_1',
          name: 'structured_tool',
          arguments: '{"path":"README.md"}',
        },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    });
    clearSessionProvider('session-xai');
  });

  describe('xAI 服务端搜索工具(x_search)注入', () => {
    async function runXaiTransforms(sessionSuffix: string, body: Record<string, unknown>, fastMembers?: string[] | null, expectedPrice?: 'standard' | 'priority'): Promise<unknown> {
      const host = await freshCodexProxyHost();
      if (fastMembers !== undefined) {
        const { setXaiDiscoveredModels } = await import('../active-catalog.js');
        setXaiDiscoveredModels(fastMembers?.map(id => ({ id: `xai/${id}`, contextWindow: 500000, nativeApi: 'openai-responses' })) ?? null);
      }
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const sessionId = `session-xsearch-${sessionSuffix}`;
      const threadId = `thread-xsearch-${sessionSuffix}`;
      host.registerComposed(sessionId, threadId, 'PRODUCT_PROMPT');
      setSessionProvider(sessionId, 'xai');

      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const { registerUsagePricing, clearUsagePricing } = await import('../model-usage-pricing.js');
      const resolvePrice = registerUsagePricing(sessionId);
      const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': threadId } };
      let current: unknown = body;
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      if (expectedPrice) {
        const { setXaiDiscoveredModels } = await import('../active-catalog.js');
        setXaiDiscoveredModels(null);
        const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
        const sink = observer({ ...ctx, upstreamBase: 'https://api.x.ai/v1', status: 200,
          requestHeaders: ctx.headers, responseHeaders: { 'content-type': 'text/event-stream' },
          requestBody: Buffer.from(JSON.stringify(current)) });
        sink?.onData?.(Buffer.from('data: ' + JSON.stringify({ type: 'response.completed',
          response: { usage: { input_tokens: 30, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } } },
        }) + '\n\n'));
        sink?.onEnd?.();
        expect(resolvePrice({ threadId, inputTokens: 30, outputTokens: 5, cacheReadTokens: 10 })).toBe(expectedPrice);
      }
      clearUsagePricing(sessionId);
      clearSessionProvider(sessionId);
      return current;
    }

    it.each([
      ['grok-4.7', 'priority', true, 'grok-4.7-build-fast', undefined],
      ['grok-4.7', undefined, true, 'grok-4.7', undefined],
      ['grok-4.7', 'priority', false, 'grok-4.7', undefined],
      ['grok-4.7', 'priority', null, 'grok-4.7', undefined],
      ['grok-4.6', 'priority', true, 'grok-4.6', undefined],
      ['grok-4.7', 'default', false, 'grok-4.7', 'default'],
    ] as const)('Fast mapping %s tier=%s available=%s', async (model, tier, available, expected, expectedTier) => {
      const out = await runXaiTransforms('fast', { model: `xai/${model}`, input: [], service_tier: tier },
        available === null ? null : ['grok-4.7', 'grok-4.6', ...(available ? ['grok-4.7-build-fast'] : [])],
        expected === 'grok-4.7-build-fast' ? 'priority' : 'standard') as Record<string, unknown>;
      expect(out.model).toBe(expected);
      expect(out.service_tier).toBe(expectedTier);
    });

    it.each([
      ['gzip', false], ['br', false], ['gzip', true], ['br', true],
    ] as const)('negotiates uncompressed xAI usage when the client accepts %s (Fast available=%s)', async (encoding, available) => {
      const host = await freshCodexProxyHost();
      const { setXaiDiscoveredModels } = await import('../active-catalog.js');
      const { registerUsagePricing, clearUsagePricing } = await import('../model-usage-pricing.js');
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      const { setProviderOAuthTokenReader } = await import('../provider-route.js');
      const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      setXaiDiscoveredModels(['grok-4.7', ...(available ? ['grok-4.7-build-fast'] : [])]
        .map(id => ({ id: `xai/${id}`, contextWindow: 500000, nativeApi: 'openai-responses' })));
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
      await host.ensureCodexProxyReady();
      const options = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      host.registerComposed('compression-session', 'compression-thread', 'PRODUCT_PROMPT');
      host.setCodexProxyAuthInjection('env-key');
      setSessionProvider('compression-session', 'xai');
      setProviderOAuthTokenReader(() => 'fixture-xai-token');
      const resolvePrice = registerUsagePricing('compression-session');
      let acceptedEncoding: string | undefined;
      let outboundModel: string | undefined;
      const wire = 'data: ' + JSON.stringify({ type: 'response.completed', response: {
        usage: { input_tokens: 30, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } },
      } }) + '\n\n';
      const server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        outboundModel = JSON.parse(Buffer.concat(chunks).toString()).model;
        acceptedEncoding = req.headers['accept-encoding'];
        const compress = acceptedEncoding !== 'identity';
        res.writeHead(200, { 'content-type': 'text/event-stream', ...(compress ? { 'content-encoding': encoding } : {}) });
        res.end(compress ? (encoding === 'gzip' ? gzipSync(wire) : brotliCompressSync(wire)) : wire);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const proxy = await real.createAnthropicCompatProxy({ upstream: () => upstream,
        transformRequest: options.transformRequest, responseObserver: options.responseObserver,
        routingTransform: async (body, ctx) => ({ ...(await options.routingTransform(body, ctx)), upstreamOverride: upstream }),
      });
      try {
        const response = await fetch(`${proxy.url}/responses`, { method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': 'compression-thread', 'accept-encoding': encoding },
          body: JSON.stringify({ model: 'xai/grok-4.7', service_tier: 'priority', input: [] }),
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(wire);
        expect(acceptedEncoding).toBe('identity');
        expect(outboundModel).toBe(available ? 'grok-4.7-build-fast' : 'grok-4.7');
        expect(resolvePrice({ threadId: 'compression-thread', inputTokens: 30, outputTokens: 5, cacheReadTokens: 10 }))
          .toBe(available ? 'priority' : 'standard');
      } finally {
        await proxy.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        clearUsagePricing('compression-session');
        clearSessionProvider('compression-session');
        setProviderOAuthTokenReader(() => null);
        setXaiDiscoveredModels(null);
      }
    });

    it('captures served model on non-xAI HTTP /responses (including gzip) and WebSocket response.completed without overriding priceVariant', async () => {
      const host = await freshCodexProxyHost();
      const { registerUsagePricing, clearUsagePricing } = await import('../model-usage-pricing.js');
      const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
      await host.ensureCodexProxyReady();
      const options = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      host.registerComposed('codex-non-xai-session', 'codex-non-xai-thread', 'PRODUCT_PROMPT');
      host.setCodexProxyAuthInjection('env-key');
      const resolveObserved = registerUsagePricing('codex-non-xai-session', true);
      const httpWire = 'data: ' + JSON.stringify({
        type: 'response.completed',
        response: {
          model: 'gpt-5.4-codex',
          usage: { input_tokens: 40, output_tokens: 12, input_tokens_details: { cached_tokens: 15 } },
        },
      }) + '\n\n';
      const server = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
        res.end(gzipSync(httpWire));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const proxy = await real.createAnthropicCompatProxy({
        upstream: () => upstream,
        transformRequest: options.transformRequest,
        responseObserver: options.responseObserver,
        routingTransform: async (body, ctx) => ({ ...(await options.routingTransform(body, ctx)), upstreamOverride: upstream }),
      });
      try {
        const res = await fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': 'codex-non-xai-thread', 'accept-encoding': 'gzip' },
          body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
        });
        expect(res.status).toBe(200);
        await res.text();
        await new Promise(resolveWait => setTimeout(resolveWait, 30));
        expect(resolveObserved({ threadId: 'codex-non-xai-thread', inputTokens: 40, outputTokens: 12, cacheReadTokens: 15 }))
          .toEqual({ model: 'gpt-5.4-codex', requestedAt: expect.any(Number) });

        const wsTransform = options.webSocketTransforms({
          url: '/backend-api/codex/responses',
          headers: { 'thread-id': 'codex-non-xai-thread' },
        });
        const wsPayload = Buffer.from(JSON.stringify({
          type: 'response.completed',
          response: {
            model: 'gpt-5.4-ws',
            usage: { input_tokens: 88, output_tokens: 19, input_tokens_details: { cached_tokens: 30 } },
          },
        }));
        const wsHeader = wsPayload.length < 126
          ? Buffer.from([0x81, wsPayload.length])
          : Buffer.from([0x81, 126, (wsPayload.length >> 8) & 0xff, wsPayload.length & 0xff]);
        wsTransform.inbound.resume();
        wsTransform.inbound.write(Buffer.concat([wsHeader, wsPayload]));
        await new Promise<void>(resolveEnd => wsTransform.inbound.end(resolveEnd));
        expect(resolveObserved({ threadId: 'codex-non-xai-thread', inputTokens: 88, outputTokens: 19, cacheReadTokens: 30 }))
          .toEqual({ model: 'gpt-5.4-ws' });
      } finally {
        await proxy.dispose();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        clearUsagePricing('codex-non-xai-session');
      }
    });

    it('captures served model and links request identity on local-handler bridged Codex responses', async () => {
      const host = await freshCodexProxyHost();
      const { registerUsagePricing, clearUsagePricing } = await import('../model-usage-pricing.js');
      const { ModelRequestUsageTurn, bindHttpModelRequest } = await import('../model-request-usage.js');
      const { createModelRequestIdentity, MODEL_REQUEST_SOURCE } = await import('@cindy/maker-core/tool-lifecycle');
      const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
      await host.ensureCodexProxyReady();
      const options = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      expect(options.localResponseObserver).toBeTypeOf('function');

      const sessionId = 'codex-local-bridge-session';
      const threadId = 'codex-local-bridge-thread';
      host.registerComposed(sessionId, threadId, 'PRODUCT_PROMPT');
      const resolveObserved = registerUsagePricing(sessionId, true);
      const turn = new ModelRequestUsageTurn(sessionId);
      const identity = createModelRequestIdentity();
      let mode: 'sse' | 'json' | 'error' = 'sse';

      const proxy = await real.createAnthropicCompatProxy({
        upstream: () => 'http://127.0.0.1:2/v1',
        localResponseObserver: options.localResponseObserver,
        routingTransform: (_body, ctx) => ({
          localHandler: async ({ res }) => {
            if (mode === 'sse') {
              bindHttpModelRequest(ctx.headers, sessionId, identity, { threadId, turnId: 'turn-1' });
              res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
              res.write('event: response.completed\ndata: ' + JSON.stringify({
                type: 'response.completed',
                response: {
                  id: 'resp_local_sse',
                  model: 'deepseek-chat',
                  usage: { input_tokens: 120, output_tokens: 34, input_tokens_details: { cached_tokens: 40 } },
                },
              }) + '\n\n');
              res.end();
              return;
            }
            if (mode === 'json') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({
                id: 'resp_local_json',
                model: 'deepseek-reasoner',
                usage: { input_tokens: 75, output_tokens: 18, input_tokens_details: { cached_tokens: 15 } },
              }));
              return;
            }
            res.writeHead(403, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              model: 'should-not-capture',
              usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
            }));
          },
        }),
      });
      try {
        const sseRes = await fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': threadId },
          body: JSON.stringify({ model: 'deepseek-chat', stream: true, input: [] }),
        });
        expect(sseRes.status).toBe(200);
        await sseRes.text();
        expect(resolveObserved({ threadId, inputTokens: 120, outputTokens: 34, cacheReadTokens: 40 }))
          .toEqual({ model: 'deepseek-chat' });

        const linkedRow: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; requestId?: string; requestStartedAt?: number } = {
          inputTokens: 80, outputTokens: 34, cacheReadTokens: 40, cacheCreationTokens: 0,
        };
        turn.project({ [MODEL_REQUEST_SOURCE]: { agent: 'codex', threadId, turnId: 'turn-1' } }, linkedRow);
        turn.close();
        expect(linkedRow).toMatchObject({ requestId: identity.requestId, requestStartedAt: identity.requestStartedAt });

        mode = 'json';
        const jsonRes = await fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': threadId },
          body: JSON.stringify({ model: 'deepseek-reasoner', stream: false, input: [] }),
        });
        expect(jsonRes.status).toBe(200);
        await jsonRes.text();
        expect(resolveObserved({ threadId, inputTokens: 75, outputTokens: 18, cacheReadTokens: 15 }))
          .toEqual({ model: 'deepseek-reasoner' });

        mode = 'error';
        const errRes = await fetch(`${proxy.url}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': threadId },
          body: JSON.stringify({ model: 'should-not-capture', stream: false, input: [] }),
        });
        expect(errRes.status).toBe(403);
        await errRes.text();
        expect(resolveObserved({ threadId, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0 })).toBeUndefined();
      } finally {
        turn.close();
        await proxy.dispose();
        clearUsagePricing(sessionId);
      }
    });

    it('preserves priority when an xAI session sends a request through the default OpenAI route', async () => {
      const out = await runXaiTransforms('fast-other-route', {
        model: 'chatgpt/gpt-5.5', input: [], service_tier: 'priority',
      }, null) as Record<string, unknown>;
      expect(out.service_tier).toBe('priority');
      expect(out.model).not.toContain('grok');
    });

    it('独立 xAI 账号(auth.native=xai、id 非 xai)的会话同样走 xAI 兼容改写:tool-less compact 不会带着 tool_choice 裸发(#4888)', async () => {
      const host = await freshCodexProxyHost();
      const { buildUserProvider } = await import('@cindy/model-providers');
      const { setCustomProviders } = await import('../active-catalog.js');
      setCustomProviders([buildUserProvider({
        id: 'grok-second',
        name: 'Second Grok',
        auth: { method: 'oauth', native: 'xai' },
        runtimes: {},
      })]);
      try {
        const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
        mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
          url: 'http://127.0.0.1:43210',
          dispose: vi.fn(async () => undefined),
        });
        await host.ensureCodexProxyReady();
        host.registerComposed('session-xai-account', 'thread-xai-account', 'PRODUCT_PROMPT');
        setSessionProvider('session-xai-account', 'grok-second');
        const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
        const ctx = { method: 'POST', url: '/responses/compact', headers: { 'thread-id': 'thread-xai-account' } };
        let current: unknown = {
          model: 'xai/grok-4.5',
          instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
          reasoning: { effort: 'high', summary: 'auto' },
          tools: [],
          tool_choice: 'auto',
          input: [{ role: 'user', content: '压缩上下文' }],
        };
        for (const transform of transforms) {
          const next = transform(current, ctx);
          if (next !== null && next !== undefined) current = next;
        }
        clearSessionProvider('session-xai-account');
        const out = current as Record<string, unknown>;
        expect(out.tools).toEqual([{ type: 'x_search' }]);
        expect(out.tool_choice).toBe('auto');
        expect(out.instructions).toBeUndefined();
        expect(out.reasoning).toEqual({ effort: 'high', summary: 'auto' });
      } finally {
        setCustomProviders([]);
      }
    });

    it('独立 xAI 账号目录暂未包含当前模型时,按具体模型回退 first-party xai 目录,不误判成不支持 reasoning(#4892 review)', async () => {
      const { resolveXaiCodexCatalogModel } = await import('../codex-proxy-host.desktop.js');
      const model = (id: string, efforts: string[]) => ({ id, name: id, efforts, defaultEffort: efforts[0] ?? 'medium' });
      const providers = [
        { id: 'xai', models: { codex: [model('xai/grok-4.5', ['low', 'medium', 'high']), model('xai/grok-code-fast', [])] } },
        { id: 'grok-third', models: { codex: [model('xai/grok-4.7', ['low', 'medium', 'high', 'xhigh'])] } },
      ] as never;
      expect(resolveXaiCodexCatalogModel(providers, 'grok-third', 'xai/grok-4.7')?.efforts).toHaveLength(4);
      expect(resolveXaiCodexCatalogModel(providers, 'grok-third', 'xai/grok-4.5')?.efforts).toHaveLength(3);
      expect(resolveXaiCodexCatalogModel(providers, 'grok-third', 'xai/grok-code-fast')?.efforts).toHaveLength(0);
      expect(resolveXaiCodexCatalogModel(providers, 'grok-third', 'xai/grok-unknown')).toBeUndefined();
      expect(resolveXaiCodexCatalogModel(providers, 'xai', 'xai/grok-4.7')).toBeUndefined();
    });

    it('请求原本没有 tools 时也补上 x_search(Grok 默认就该能搜 X)', async () => {
      const out = (await runXaiTransforms('no-tools', {
        model: 'xai/grok-4.5',
        input: [{ role: 'user', content: 'X 上今天 AI 圈在聊什么' }],
      })) as Record<string, unknown>;

      expect(out.tools).toEqual([{ type: 'x_search' }]);
    });

    it('first-party xAI 过滤空工具后仍保留 tool_choice:none,避免重新注入的 x_search 被调用', async () => {
      const out = (await runXaiTransforms('none-after-filter', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }],
        tool_choice: 'none',
        parallel_tool_calls: false,
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tools).toEqual([{ type: 'x_search' }]);
      expect(out.tool_choice).toBe('none');
      expect(out.parallel_tool_calls).toBe(false);
    });

    it('全量过滤后,对象形态的强制 tool_choice 收敛为 none(不删除、不放宽)', async () => {
      const out = (await runXaiTransforms('forced-choice-after-full-filter', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }],
        tool_choice: { type: 'function', name: 'multi_agent_v1' },
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tools).toEqual([{ type: 'x_search' }]);
      expect(out.tool_choice).toBe('none');
    });

    it('全量过滤后保留 tool_choice:auto(不收敛为 none),让重新注入的 x_search 可被自动选择', async () => {
      const out = (await runXaiTransforms('auto-after-full-filter', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }],
        tool_choice: 'auto',
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tools).toEqual([{ type: 'x_search' }]);
      expect(out.tool_choice).toBe('auto');
    });

    it('first-party xAI cache-only search + tool_choice:none 不注入 x_search 且清理控制字段', async () => {
      const out = (await runXaiTransforms('cache-only-none', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'web_search', external_web_access: false }],
        tool_choice: 'none',
        parallel_tool_calls: false,
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out).not.toHaveProperty('tools');
      expect(out).not.toHaveProperty('tool_choice');
      expect(out).not.toHaveProperty('parallel_tool_calls');
    });

    it('上游已声明 x_search 时不重复注入,也不覆盖其参数', async () => {
      const out = (await runXaiTransforms('already-declared', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'x_search', from_date: '2026-07-01', to_date: '2026-07-28' }],
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tools).toEqual([{ type: 'x_search', from_date: '2026-07-01', to_date: '2026-07-28' }]);
    });

    it('tool_choice:required + 唯一 function tool → 收窄成指名该 function,x_search 仍照常声明', async () => {
      const out = (await runXaiTransforms('forced-single', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'function', name: 'read_file' }],
        tool_choice: 'required',
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tool_choice).toEqual({ type: 'function', name: 'read_file' });
      expect(out.tools).toEqual([{ type: 'function', name: 'read_file' }, { type: 'x_search' }]);
    });

    it('tool_choice:required + 多个 function tool → 保留 required(Responses 无法表达子集限定)', async () => {
      const out = (await runXaiTransforms('forced-multi', {
        model: 'xai/grok-4.5',
        tools: [
          { type: 'function', name: 'read_file' },
          { type: 'function', name: 'write_file' },
        ],
        tool_choice: 'required',
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tool_choice).toBe('required');
      expect(out.tools).toEqual([
        { type: 'function', name: 'read_file' },
        { type: 'function', name: 'write_file' },
        { type: 'x_search' },
      ]);
    });

    it('tool_choice:auto 不被改写', async () => {
      const out = (await runXaiTransforms('auto-choice', {
        model: 'xai/grok-4.5',
        tools: [{ type: 'function', name: 'read_file' }],
        tool_choice: 'auto',
        input: [{ role: 'user', content: 'hi' }],
      })) as Record<string, unknown>;

      expect(out.tool_choice).toBe('auto');
    });

    it('强制选择被过滤的 namespace 工具时收敛为 none,不放宽为 auto(即使补了 x_search)', async () => {
      const out = await runXaiTransforms('forced-filtered', {
        model: 'xai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
        tool_choice: { type: 'namespace', name: 'multi_agent_v1' },
        input: [{ role: 'user', content: 'hi' }],
      }) as Record<string, unknown>;

      expect(out.tools).toEqual([
        { type: 'function', name: 'exec_command' },
        { type: 'x_search' },
      ]);
      expect(out.tool_choice).toBe('none');
    });

    it.each(['xai/grok-code-fast', 'xai/grok-build-preview'])(
      '编码模型 %s 不注入(该系列没有 agentic 搜索工具面,带上会被上游拒)',
      async (model) => {
        const out = (await runXaiTransforms(`coding-${model}`, {
          model,
          tools: [{ type: 'function', name: 'read_file' }],
          input: [{ role: 'user', content: 'hi' }],
        })) as Record<string, unknown>;

        expect(out.tools).toEqual([{ type: 'function', name: 'read_file' }]);
      },
    );
  });

  describe('xAI 加密 reasoning 回放形状', () => {
    async function runXaiReasoningTransforms(
      suffix: string,
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const host = await freshCodexProxyHost();
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const sessionId = `session-reasoning-shape-${suffix}`;
      const threadId = `thread-reasoning-shape-${suffix}`;
      host.registerComposed(sessionId, threadId, 'PRODUCT_PROMPT');
      setSessionProvider(sessionId, 'xai');

      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': threadId } };
      let current: unknown = body;
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      clearSessionProvider(sessionId);
      return current as Record<string, unknown>;
    }

    const reasoningItemFrom = (input: unknown[]): Record<string, unknown> =>
      input.find(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null && (item as { type?: unknown }).type === 'reasoning',
      ) ?? {};

    it('剥掉 codex 多序列化出来的键，只留 Responses 契约里的四个', async () => {
      const out = await runXaiReasoningTransforms('strips-extra-keys', {
        model: 'xai/grok-4.5',
        input: [
          {
            type: 'reasoning',
            id: 'rs_keep_me',
            summary: [{ type: 'summary_text', text: 'thinking' }],
            content: null,
            internal_chat_message_metadata_passthrough: { turn_id: 't1' },
            encrypted_content: 'BLOB-KEEP',
          },
        ],
      });

      const reasoning = reasoningItemFrom(out.input as unknown[]);
      expect(Object.keys(reasoning).sort()).toEqual(['encrypted_content', 'id', 'summary', 'type']);
      expect(reasoning.encrypted_content).toBe('BLOB-KEEP');
      expect(reasoning.summary).toEqual([{ type: 'summary_text', text: 'thinking' }]);
      expect(reasoning.id).toBe('rs_keep_me');
    });

    it('id 是空串时也要真的剥掉，而不是当作“没变”原样透传', async () => {
      const out = await runXaiReasoningTransforms('empty-id', {
        model: 'xai/grok-4.5',
        input: [{ type: 'reasoning', id: '', summary: [], encrypted_content: 'BLOB-EMPTY-ID' }],
      });

      const reasoning = reasoningItemFrom(out.input as unknown[]);
      expect(Object.keys(reasoning).sort()).toEqual(['encrypted_content', 'summary', 'type']);
      expect(reasoning.encrypted_content).toBe('BLOB-EMPTY-ID');
    });

    it('codex 不发 id 时不编造一个（实测 xAI 不需要 id 也能解开 blob）', async () => {
      const out = await runXaiReasoningTransforms('no-id', {
        model: 'xai/grok-4.5',
        input: [{ type: 'reasoning', summary: [], content: null, encrypted_content: 'BLOB-NO-ID' }],
      });

      const reasoning = reasoningItemFrom(out.input as unknown[]);
      expect(Object.keys(reasoning).sort()).toEqual(['encrypted_content', 'summary', 'type']);
      expect(reasoning.encrypted_content).toBe('BLOB-NO-ID');
    });
  });

  describe('xAI collab agent_message 跨源回放', () => {
    async function runXaiInputTransforms(
      suffix: string,
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      const host = await freshCodexProxyHost();
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const sessionId = `session-agent-message-${suffix}`;
      const threadId = `thread-agent-message-${suffix}`;
      host.registerComposed(sessionId, threadId, 'PRODUCT_PROMPT');
      setSessionProvider(sessionId, 'xai');

      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const ctx = { method: 'POST', url: '/responses', headers: { 'thread-id': threadId } };
      let current: unknown = body;
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      clearSessionProvider(sessionId);
      return current as Record<string, unknown>;
    }

    it('把 agent_message 降级成 assistant message，丢掉 content 里的 encrypted_content', async () => {
      const out = await runXaiInputTransforms('collab-to-message', {
        model: 'xai/grok-4.5',
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
          {
            type: 'agent_message',
            author: '/root/official_pr_rules',
            recipient: '/root',
            content: [
              {
                type: 'input_text',
                text: 'Message Type: FINAL_ANSWER\nTask name: /root\nPayload:\n已完成只读审查',
              },
              { type: 'encrypted_content', encrypted_content: 'gAAAAA-openai-collab-blob' },
            ],
            internal_chat_message_metadata_passthrough: { turn_id: 't1' },
          },
        ],
      });

      const input = out.input as Array<Record<string, unknown>>;
      expect(input).toHaveLength(2);
      expect(input[0]).toMatchObject({ type: 'message', role: 'user' });
      expect(input[1]).toEqual({
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text:
              '[collab /root/official_pr_rules]\n'
              + 'Message Type: FINAL_ANSWER\nTask name: /root\nPayload:\n已完成只读审查',
          },
        ],
      });
      expect(JSON.stringify(input[1])).not.toContain('agent_message');
      expect(JSON.stringify(input[1])).not.toContain('encrypted_content');
      expect(JSON.stringify(input[1])).not.toContain('gAAAAA-openai-collab-blob');
    });

    it('未知 input type 直接丢掉，不原样透传给 xAI', async () => {
      const out = await runXaiInputTransforms('drop-unknown', {
        model: 'xai/grok-4.5',
        input: [
          { type: 'message', role: 'user', content: 'hi' },
          { type: 'web_search_end', call_id: 'c1', query: 'x' },
          { type: 'mcp_tool_call_end', call_id: 'c2' },
        ],
      });

      const input = out.input as Array<Record<string, unknown>>;
      expect(input).toHaveLength(1);
      expect(input[0]).toMatchObject({ type: 'message', role: 'user' });
    });
  });

  it('sanitizes ModelInput for gateway grok and preserves Codex tool images', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-gateway-grok', 'thread-gateway-grok', 'PRODUCT_PROMPT');
    setSessionProvider('session-gateway-grok', 'xd');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'x-ai/grok-4.5',
      tools: [{ type: 'custom', name: 'exec', format: { type: 'text' } }],
      input: [
        { type: 'message', role: 'user', content: 'go' },
        {
          type: 'agent_message',
          author: '/root',
          content: [{ type: 'input_text', text: 'done' }],
        },
        {
          type: 'reasoning',
          id: 'rs_1',
          content: null,
          encrypted_content: 'BLOB',
        },
        { type: 'custom_tool_call', name: 'exec', call_id: 'read_image', input: 'view_image()' },
        { type: 'custom_tool_call_output', call_id: 'read_image', output: [
          { type: 'input_text', text: 'Script completed' },
          { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
        ] },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-gateway-grok' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    const input = (current as { input: Array<Record<string, unknown>> }).input;
    expect(input).toEqual(expect.arrayContaining([
      { type: 'message', role: 'user', content: 'go' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '[collab /root]\ndone' }],
      },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'BLOB' },
      { type: 'function_call_output', call_id: 'read_image', output: [
        { type: 'input_text', text: 'Script completed' },
        { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
      ] },
    ]));
    expect(input.filter(item => item.type === 'function_call')).toEqual([
      expect.objectContaining({ call_id: 'read_image' }),
    ]);
    expect(input.some((item) => item.type === 'agent_message')).toBe(false);
    expect(JSON.stringify(current)).not.toContain('"content":null');
    clearSessionProvider('session-gateway-grok');
  });

  it.each(['x-ai/grok-code-fast', 'x-ai/grok-build-0.1'])(
    'drops reasoning for gateway non-reasoning model %s',
    async (model) => {
      const host = await freshCodexProxyHost();
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      const sessionId = `session-gateway-${model}`;
      const threadId = `thread-gateway-${model}`;
      host.registerComposed(sessionId, threadId, 'PRODUCT_PROMPT');
      setSessionProvider(sessionId, 'xd');

      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model,
        input: [
          { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'BLOB' },
          { type: 'message', role: 'user', content: 'hi' },
        ],
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': threadId },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      const input = (current as { input: Array<Record<string, unknown>> }).input;
      expect(input.some((item) => item.type === 'reasoning')).toBe(false);
      expect(input).toEqual(expect.arrayContaining([
        { type: 'message', role: 'user', content: 'hi' },
      ]));
      clearSessionProvider(sessionId);
    },
  );

  it('registers a ModelInput 422 recovery rule for LiteLLM-wrapped xAI errors', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const rules = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.recoveryRules ?? [];
    const rule = rules.find((candidate: { id?: string }) => candidate.id === 'xai_model_input');
    expect(rule).toBeDefined();
    expect(rule.matches(
      'unexpected status 422 Unprocessable Entity: litellm.BadRequestError: XaiException - '
      + '{"error":"Failed to deserialize the JSON body into the target type: '
      + 'data did not match any variant of untagged enum ModelInput"}',
    )).toBe(true);
  });

  it('leaves custom_tool_call history untouched for non-xAI requests', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-openai-custom-tool', 'thread-openai-custom-tool', 'PRODUCT_PROMPT');
    setSessionProvider('session-openai-custom-tool', 'openai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const originalInput = [
      {
        type: 'custom_tool_call',
        id: 'ctc_1',
        status: 'completed',
        call_id: 'call_exec_1',
        name: 'exec',
        input: 'console.log(1)',
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_exec_1',
        output: [{ type: 'input_text', text: 'ok' }],
      },
      { role: 'user', content: 'hello' },
    ];
    let current: unknown = {
      model: 'gpt-5.4',
      input: originalInput,
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-openai-custom-tool' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'gpt-5.4',
      input: originalInput,
    });
    clearSessionProvider('session-openai-custom-tool');
  });

  it.each([
    'moonshot/kimi-k3',
    'moonshotai/kimi-k3',
    'deepseek/deepseek-v4-pro',
    'deepseek/deepseek-v4-flash',
  ])('normalizes strict gateway history for model %s', async (model) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model,
      input: [
        { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '我先检查项目目录。' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '' }],
        },
        { type: 'function_call', name: 'exec_command', call_id: 'call_2', arguments: '{"cmd":"git status"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '/repo' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '接着检查工作区。' }],
        },
        { type: 'function_call_output', call_id: 'call_2', output: 'clean' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model,
      input: [
        { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '/repo' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '我先检查项目目录。' }],
        },
        { type: 'function_call', name: 'exec_command', call_id: 'call_2', arguments: '{"cmd":"git status"}' },
        { type: 'function_call_output', call_id: 'call_2', output: 'clean' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '接着检查工作区。' }],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
    });
  });

  it.each(['env-key', 'oauth-bearer'] as const)('repairs legacy tool ids in tool-less compact requests (%s)', async (auth) => {
    const host = await freshCodexProxyHost();
    host.setCodexProxyAuthInjection(auth);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    await host.ensureCodexProxyReady();
    const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
    const original = {
      model: 'gpt-6',
      input: [
        { type: 'custom_tool_call', id: 'fc_legacy', name: 'exec', call_id: 'call_legacy', input: 'text(1)' },
        { type: 'custom_tool_call_output', id: 'ctco_result', call_id: 'call_legacy', output: '1' },
        { type: 'custom_tool_call', id: `msg_${'x'.repeat(60)}`, name: 'exec', call_id: 'call_large', input: 'text(2)' },
        { type: 'custom_tool_call_output', id: `msg_${'x'.repeat(60)}`, call_id: 'call_large', output: '2' },
      ],
    };
    let current: unknown = original;
    for (const transform of config.transformRequest) {
      current = transform(current, { reqId: 8001, method: 'POST', url: '/responses/compact', headers: {} }) ?? current;
    }
    expect(current).toMatchObject({ input: [
      { ...original.input[0], id: 'ctc_legacy' }, original.input[1],
      { ...original.input[2], id: `ctc_${'x'.repeat(60)}` },
      { ...original.input[3], id: expect.stringMatching(/^ctco_[a-f0-9]{59}$/) },
    ] });
    expect(original.input[0].id).toBe('fc_legacy');
    expect(original.input[3].id).toBe(`msg_${'x'.repeat(60)}`);
    expect(config.transformResponse({ reqId: 8001, responseHeaders: { 'content-type': 'application/json' } })).toBeNull();
  });

  it.each(['openai-responses', 'openai-chat'] as const)('round-trips exec with a %s runtime default and an effective Responses model', async (wireProtocol) => {
    const host = await freshCodexProxyHost();
    const received: Array<{ path: string; body: Record<string, unknown> }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          id: 'resp_local', object: 'response', status: 'completed', output: [
            { type: 'message', id: 'msg_local', role: 'assistant', content: [{ type: 'output_text', text: 'continued' }] },
          ],
        }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    setCustomProviderKeyReader(() => 'fixture-key');
    setCustomProviders([buildUserProvider({
      id: 'stealth',
      name: 'Stealth',
      runtimes: {
        codex: {
          baseUrl,
          wireProtocol,
          models: [{ id: 'stealth/ox-alpha', name: 'OX Alpha', route: {
            baseUrl, wireProtocol: 'openai-responses',
          } }],
        },
      },
    })]);
    host.registerComposed('session-stealth-exec', 'thread-stealth-exec', 'PRODUCT_PROMPT');
    setSessionProvider('session-stealth-exec', 'stealth');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    try {
      await host.ensureCodexProxyReady();

      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'stealth/ox-alpha',
        tools: [
          { type: 'custom', name: 'exec', description: 'run a command' },
          { type: 'custom', name: 'apply_patch', description: 'edit files' },
          { type: 'function', name: 'read_file', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
        input: [
          { type: 'custom_tool_call', id: 'ctc_1', status: 'completed',
            name: 'exec', call_id: 'old_call', input: 'text("old")' },
          { type: 'custom_tool_call_output', call_id: 'old_call', output: 'old result' },
        ],
      };
      const ctx = {
        reqId: 3168,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-stealth-exec' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'exec',
            description: expect.stringContaining('run a command'),
            parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
          }),
          expect.objectContaining({
            type: 'function',
            name: 'apply_patch',
            description: 'edit files',
            parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
          }),
          { type: 'function', name: 'read_file', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'function', name: 'exec' },
        input: [
          expect.objectContaining({
            type: 'function_call', id: 'fc_1', status: 'completed', name: 'exec',
            arguments: '{"input":"text(\\"old\\")"}',
          }),
          { type: 'function_call_output', call_id: 'old_call', output: 'old result' },
        ],
      });

      const responseTransform = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformResponse({
        reqId: 3168,
        responseHeaders: { 'content-type': 'text/event-stream' },
      });
      const chunks: Buffer[] = [];
      responseTransform.on('data', (chunk: Buffer) => chunks.push(chunk));
      const completed = new Promise<void>((resolve, reject) => {
        responseTransform.once('end', resolve);
        responseTransform.once('error', reject);
      });
      const call = { type: 'function_call', id: 'fc_1', name: 'exec', call_id: 'call_exec', arguments: '' };
      responseTransform.end([
        { type: 'response.output_item.added', output_index: 0, item: call },
        { type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0,
          arguments: '{"input":"text(\\"local\\")"}' },
        { type: 'response.output_item.done', output_index: 0,
          item: { ...call, arguments: '{"input":"text(\\"local\\")"}' } },
      ].map((value) => `data: ${JSON.stringify(value)}\n\n`).join(''));
      await completed;
      const events = Buffer.concat(chunks).toString('utf8').split('\n')
        .filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
      expect(events.map((event) => event.type)).toEqual([
        'response.output_item.added',
        'response.custom_tool_call_input.delta',
        'response.custom_tool_call_input.done',
        'response.output_item.done',
      ]);
      expect(events[1]).toMatchObject({ item_id: 'ctc_1', delta: 'text("local")' });
      expect(events[0].item.id).toBe('ctc_1');
      expect(events[3].item).toEqual({
        id: 'ctc_1',
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'call_exec',
        input: 'text("local")',
      });
      const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const proxy = await actualProxy.createAnthropicCompatProxy(mockState.createAnthropicCompatProxy.mock.calls[0]![0]);
      try {
        const response = await fetch(`${proxy.url}/responses`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-stealth-exec' },
          body: JSON.stringify({ model: 'stealth/ox-alpha', stream: false,
            tools: [{ type: 'custom', name: 'exec', description: 'run a command' }],
            input: [events[3].item, { type: 'custom_tool_call_output', call_id: 'call_exec', output: 'local result' }],
          }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ output: [{ content: [{ text: 'continued' }] }] });
        expect(received).toEqual([{ path: '/v1/responses', body: expect.objectContaining({
          tools: [expect.objectContaining({ type: 'function', name: 'exec' })],
          input: [expect.objectContaining({ type: 'function_call', name: 'exec', call_id: 'call_exec' }),
            expect.objectContaining({ type: 'function_call_output', call_id: 'call_exec', output: 'local result' })],
        }) }]);
      } finally { await proxy.dispose(); }
    } finally {
      host.unregister('session-stealth-exec');
      clearSessionProvider('session-stealth-exec');
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('adapts exec when env-key falls through a built-in OpenAI session to XD', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.setCodexProxyAuthInjection('env-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-openai-envkey-exec', 'thread-openai-envkey-exec', 'PRODUCT_PROMPT');
    setSessionProvider('session-openai-envkey-exec', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'gpt-5.5',
        tools: [
          { type: 'custom', name: 'exec', description: 'run a command' },
          { type: 'function', name: 'read_file', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
      };
      const ctx = {
        reqId: 3262,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-openai-envkey-exec' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'exec',
            parameters: expect.objectContaining({ required: ['input'] }),
          }),
          { type: 'function', name: 'read_file', parameters: { type: 'object' } },
        ],
        tool_choice: expect.objectContaining({ type: 'function' }),
      });
    } finally {
      host.unregister('session-openai-envkey-exec');
      clearSessionProvider('session-openai-envkey-exec');
    }
  });

  it('keeps native exec when oauth-bearer adopts the built-in OpenAI session', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.setCodexProxyAuthInjection('oauth-bearer');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-openai-oauth-exec', 'thread-openai-oauth-exec', 'PRODUCT_PROMPT');
    setSessionProvider('session-openai-oauth-exec', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'gpt-5.5',
        tools: [
          { type: 'custom', name: 'exec', description: 'run a command' },
          { type: 'custom', name: 'apply_patch', description: 'edit files' },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
      };
      const ctx = {
        reqId: 3263,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-openai-oauth-exec' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [
          { type: 'custom', name: 'exec' },
          { type: 'custom', name: 'apply_patch', description: 'edit files' },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
      });
    } finally {
      host.unregister('session-openai-oauth-exec');
      clearSessionProvider('session-openai-oauth-exec');
    }
  });

  it('uses the resolved pool connection capability instead of falling back to built-in OpenAI under oauth-bearer', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { bindPoolExecutionRoute } = await import('../../subscription-accounts/session.js');
    const customProvider = buildUserProvider({
      id: 'sensenova-pool-member',
      name: 'SenseNova Pool Member',
      runtimes: {
        codex: {
          baseUrl: 'https://token.sensenova.cn/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: 'sensenova-6.9-flash', name: 'SenseNova 6.9 Flash' }],
        },
      },
    });
    setActiveCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, customProvider] });
    host.setCodexProxyAuthInjection('oauth-bearer');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-pool-exec', 'thread-pool-exec', 'PRODUCT_PROMPT');
    setSessionProvider('session-pool-exec', 'pool:smart-route');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const runTransforms = (reqId: number, model: string) => {
      let current: unknown = {
        model,
        tools: [
          { type: 'custom', name: 'exec', description: 'run a command' },
          { type: 'function', name: 'wait', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
      };
      const ctx = {
        reqId,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-pool-exec' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }
      return current;
    };

    const releaseCustom = bindPoolExecutionRoute('session-pool-exec', {
      providerId: 'pool:smart-route',
      connectionId: 'sensenova-pool-member',
      captureTurnRejection: () => undefined,
      assertCurrent: () => undefined,
    });
    try {
      expect(runTransforms(3265, 'sensenova-6.9-flash')).toMatchObject({
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'exec',
            parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
          }),
          { type: 'function', name: 'wait', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'function', name: 'exec' },
      });
    } finally {
      releaseCustom();
    }

    const releaseOpenAi = bindPoolExecutionRoute('session-pool-exec', {
      providerId: 'pool:smart-route',
      connectionId: 'openai',
      captureTurnRejection: () => undefined,
      assertCurrent: () => undefined,
    });
    try {
      expect(runTransforms(3266, 'gpt-5.5')).toMatchObject({
        tools: [
          { type: 'custom', name: 'exec', description: 'run a command' },
          { type: 'function', name: 'wait', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
      });
    } finally {
      releaseOpenAi();
      host.unregister('session-pool-exec');
      clearSessionProvider('session-pool-exec');
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('keeps parallel strict-gateway tool calls grouped before their matched outputs', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'moonshotai/kimi-k3',
      parallel_tool_calls: true,
      input: [
        { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call', name: 'exec_command', call_id: 'call_2', arguments: '{"cmd":"git status"}' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '两个命令都在执行。' }],
        },
        { type: 'function_call_output', call_id: 'call_1', output: '/repo' },
        { type: 'function_call_output', call_id: 'call_2', output: 'clean' },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'moonshotai/kimi-k3',
      parallel_tool_calls: true,
      input: [
        { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
        { type: 'function_call', name: 'exec_command', call_id: 'call_2', arguments: '{"cmd":"git status"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '/repo' },
        { type: 'function_call_output', call_id: 'call_2', output: 'clean' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '两个命令都在执行。' }],
        },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] },
      ],
    });
  });

  it('replays complete DeepSeek V4.1 gateway results before interleaved developer context', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed('session-deepseek-replay', 'thread-deepseek-replay', 'PRODUCT_PROMPT');
    setSessionProvider('session-deepseek-replay', 'xd');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    try {
      await host.ensureCodexProxyReady();
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const call = { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' };
      const developer = { type: 'message', role: 'developer', content: 'Use the returned value.' };
      const output = { type: 'function_call_output', call_id: 'call_1', output: 'synthetic value' };
      const input = [call, developer, output];
      let current: unknown = { model, input };
      const ctx = {
        reqId: 8177,
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-deepseek-replay' },
        upstreamBase: XD_GATEWAY_BASE_URL + '/v1',
      };
      for (const transform of transforms) current = await transform(current, ctx) ?? current;
      expect(current).toHaveProperty('input', [call, output, developer]);
      expect(input).toEqual([call, developer, output]);
    } finally {
      host.unregister('session-deepseek-replay');
      clearSessionProvider('session-deepseek-replay');
      setXdGatewayModels([]);
    }
  });

  it('rejects an ambiguous DeepSeek gateway replay before reading the gateway key', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    const readKey = vi.fn(() => 'synthetic-gateway-key');
    const body = { model, input: [
      { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
      { type: 'message', role: 'developer', content: 'Use the returned value.' },
    ] };
    const ctx = { reqId: 8178, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-deepseek-invalid' } };
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    host.setCodexProxyGatewayKeyReader(readKey);
    host.registerComposed('session-deepseek-invalid', 'thread-deepseek-invalid', 'PRODUCT_PROMPT');
    setSessionProvider('session-deepseek-invalid', 'xd');
    try {
      const decision = await host.createModelRoutingTransform('env-key')(body, ctx);
      expect(readKey).not.toHaveBeenCalled();
      expect(decision?.localHandler).toBeTypeOf('function');
      if (!decision?.localHandler) throw new Error('expected local rejection');
      const res = { headersSent: false, destroyed: false, writeHead: vi.fn(), end: vi.fn() };
      await decision.localHandler({ rawBody: Buffer.alloc(0), parsedBody: body, ctx, res: res as unknown as ServerResponse });
      expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
      expect(JSON.parse(res.end.mock.calls[0]![0]).error.code).toBe('deepseek_tool_output_order_invalid');
    } finally {
      host.unregister('session-deepseek-invalid');
      clearSessionProvider('session-deepseek-invalid');
      setXdGatewayModels([]);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('keeps other models, providers, upstreams and compact requests outside DeepSeek replay normalization', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setXdGatewayModels, setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    setCustomProviders([buildUserProvider({
      id: 'independent-responses',
      name: 'Independent Responses',
      runtimes: { codex: { baseUrl: 'https://other.example/v1', wireProtocol: 'openai-responses', models: [{ id: model, name: 'DeepSeek' }] } },
    })]);
    host.setCodexProxyAuthInjection('env-key');
    host.registerComposed('session-xd-replay', 'thread-xd-replay', 'PRODUCT_PROMPT');
    host.registerComposed('session-other-replay', 'thread-other-replay', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-replay', 'xd');
    setSessionProvider('session-other-replay', 'independent-responses');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    try {
      await host.ensureCodexProxyReady();
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      const call = { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' };
      const developer = { type: 'message', role: 'developer', content: 'Use the value.' };
      const user = { type: 'message', role: 'user', content: 'interrupt' };
      const output = { type: 'function_call_output', call_id: 'call_1', output: 'synthetic' };
      const cases = [
        { model: 'qwen/qwen3.7-max', input: [call, developer, output], url: '/responses', thread: 'thread-xd-replay', upstream: XD_GATEWAY_BASE_URL + '/v1' },
        { model, input: [call, developer, output], url: '/responses', thread: 'thread-other-replay', upstream: XD_GATEWAY_BASE_URL + '/v1' },
        { model, input: [call, developer, output], url: '/responses', thread: 'thread-xd-replay', upstream: 'https://other.example/v1' },
        { model, input: [call, developer, output], url: '/responses/compact', thread: 'thread-xd-replay', upstream: XD_GATEWAY_BASE_URL + '/v1' },
        { model, input: [call, user, output], url: '/responses', thread: 'thread-xd-replay', upstream: XD_GATEWAY_BASE_URL + '/v1' },
      ];
      for (const item of cases) {
        let current: unknown = { model: item.model, input: item.input };
        const ctx = { reqId: 8180, method: 'POST', url: item.url, headers: { 'thread-id': item.thread }, upstreamBase: item.upstream };
        for (const transform of transforms) current = await transform(current, ctx) ?? current;
        expect(current).toHaveProperty('input', item.input);
      }
    } finally {
      host.unregister('session-xd-replay');
      host.unregister('session-other-replay');
      clearSessionProvider('session-xd-replay');
      clearSessionProvider('session-other-replay');
      setXdGatewayModels([]);
      setCustomProviders([]);
    }
  });

  it('does not reject a child whose frozen model is not DeepSeek even when its incoming model is DeepSeek', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const deepseek = 'deepseek/deepseek-v4.1-flash';
    const childModel = 'qwen/qwen3.7-max';
    const readKey = vi.fn(() => 'synthetic-gateway-key');
    setXdGatewayModels([{ id: deepseek, agents: ['codex'] }, { id: childModel, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    host.setCodexProxyGatewayKeyReader(readKey);
    host.registerComposed('session-replay-parent', 'thread-replay-parent', 'PRODUCT_PROMPT', {
      subagentRoute: { providerId: 'xd', catalogModel: childModel },
    });
    setSessionProvider('session-replay-parent', 'xd');
    expect(host.registerChildThread('thread-replay-parent', 'thread-replay-child')).toBe(true);
    try {
      const decision = await host.createModelRoutingTransform('env-key')({
        model: deepseek,
        input: [
          { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
          { type: 'message', role: 'developer', content: 'Use the returned value.' },
        ],
      }, { reqId: 8181, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-replay-child' } });
      expect(readKey).toHaveBeenCalled();
      expect(decision?.localHandler).toBeUndefined();
    } finally {
      host.unregister('session-replay-parent');
      clearSessionProvider('session-replay-parent');
      setXdGatewayModels([]);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('rejects an ambiguous replay when the child is routed to DeepSeek from a different parent model', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const deepseek = 'deepseek/deepseek-v4.1-flash';
    const parentModel = 'qwen/qwen3.7-max';
    const readKey = vi.fn(() => 'synthetic-gateway-key');
    setXdGatewayModels([{ id: deepseek, agents: ['codex'] }, { id: parentModel, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    host.setCodexProxyGatewayKeyReader(readKey);
    host.registerComposed('session-replay-reverse', 'thread-replay-reverse', 'PRODUCT_PROMPT', {
      subagentRoute: { providerId: 'xd', catalogModel: deepseek },
    });
    setSessionProvider('session-replay-reverse', 'xd');
    expect(host.registerChildThread('thread-replay-reverse', 'thread-replay-reverse-child')).toBe(true);
    const body = { model: parentModel, input: [
      { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
      { type: 'message', role: 'developer', content: 'Use the returned value.' },
    ] };
    const ctx = { reqId: 8184, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-replay-reverse-child' } };
    try {
      const decision = await host.createModelRoutingTransform('env-key')(body, ctx);
      expect(readKey).not.toHaveBeenCalled();
      if (!decision?.localHandler) throw new Error('expected local rejection');
      const res = { headersSent: false, destroyed: false, writeHead: vi.fn(), end: vi.fn() };
      await decision.localHandler({ rawBody: Buffer.alloc(0), parsedBody: body, ctx, res: res as unknown as ServerResponse });
      expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
      expect(JSON.parse(res.end.mock.calls[0]![0]).error.code).toBe('deepseek_tool_output_order_invalid');
    } finally {
      host.unregister('session-replay-reverse');
      clearSessionProvider('session-replay-reverse');
      setXdGatewayModels([]);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('preserves the unresolved child route error before DeepSeek replay validation', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    const body = { model, input: [
      { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
      { type: 'message', role: 'developer', content: 'Use the returned value.' },
    ] };
    const ctx = { reqId: 8182, method: 'POST', url: '/responses', headers: {
      'thread-id': 'thread-missing-child',
      'x-openai-subagent': 'collab_spawn',
      'x-codex-parent-thread-id': 'thread-missing-parent',
    } };
    try {
      const decision = await host.createModelRoutingTransform('env-key')(body, ctx);
      if (!decision?.localHandler) throw new Error('expected local rejection');
      const res = { headersSent: false, destroyed: false, writeHead: vi.fn(), end: vi.fn() };
      await decision.localHandler({ rawBody: Buffer.alloc(0), parsedBody: body, ctx, res: res as unknown as ServerResponse });
      expect(res.writeHead).toHaveBeenCalledWith(503, expect.any(Object));
      expect(JSON.parse(res.end.mock.calls[0]![0]).error.code).toBe('cindy_codex_parent_route_unavailable');
    } finally {
      setXdGatewayModels([]);
    }
  });

  it('does not treat the same XD model as Responses when its selected wire protocol is Chat', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog, setXdGatewayModels } = await import('../active-catalog.js');
    const { getSessionRoutingDescriptor } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    const readKey = vi.fn(() => 'synthetic-gateway-key');
    setActiveCatalog({
      ...BUNDLED_CATALOG,
      providers: BUNDLED_CATALOG.providers.map(provider => provider.id !== 'xd' ? provider : {
        ...provider,
        routing: { ...provider.routing, codex: { ...provider.routing.codex!, wireProtocol: 'openai-chat' } },
      }),
    });
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection('env-key');
    host.setCodexProxyGatewayKeyReader(readKey);
    host.registerComposed('session-replay-chat', 'thread-replay-chat', 'PRODUCT_PROMPT');
    setSessionProvider('session-replay-chat', 'xd');
    try {
      expect(getSessionRoutingDescriptor('session-replay-chat', 'codex', model)?.wireProtocol).toBe('openai-chat');
      await host.createModelRoutingTransform('env-key')({ model, input: [
        { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
        { type: 'message', role: 'developer', content: 'Use the returned value.' },
      ] }, { reqId: 8183, method: 'POST', url: '/responses', headers: { 'thread-id': 'thread-replay-chat' } });
      expect(readKey).toHaveBeenCalled();
    } finally {
      host.unregister('session-replay-chat');
      clearSessionProvider('session-replay-chat');
      setXdGatewayModels([]);
      setActiveCatalog(BUNDLED_CATALOG);
      host.setCodexProxyGatewayKeyReader(() => null);
    }
  });

  it('keeps interleaved tool history unchanged for non-strict gateway models', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const input = [
      { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: '{"cmd":"pwd"}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
      { type: 'function_call_output', call_id: 'call_1', output: '/repo' },
    ];
    const original = { model: 'qwen/qwen3.7-max', input };
    let current: unknown = original;
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual(original);
  });

  it.each([
    ['x-ai-grok/grok-4.7', 'application/json'],
    ['x-ai-grok/grok-4.7', 'text/event-stream'],
    ['deepseek/deepseek-v4.1-flash', 'application/json'],
    ['deepseek/deepseek-v4.1-flash', 'text/event-stream'],
  ])('round-trips XD Gateway colliding namespace tools for %s (%s)', async (model, contentType) => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-grok-47', 'thread-grok-47', 'PRODUCT_PROMPT');
    setSessionProvider('session-grok-47', 'xd');
    try {
      const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
      let current: unknown = {
        model,
        tools: [{ type: 'function', name: 'files__read', parameters: { type: 'object', properties: {} } },
          { type: 'namespace', name: 'files', tools: [{
          type: 'function', name: 'read', parameters: { type: 'object', properties: {} },
        }] }],
        tool_choice: { type: 'function', namespace: 'files', name: 'read' },
        input: [{ role: 'user', content: 'read a file' }],
      };
      const ctx = {
        reqId: 9401,
        method: 'POST',
        url: '/responses',
        upstreamBase: XD_GATEWAY_BASE_URL + '/v1',
        headers: { 'thread-id': 'thread-grok-47' },
      };
      for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
      expect(current).toMatchObject({
        tools: [expect.objectContaining({ type: 'function', name: 'files__read' }), expect.objectContaining({ type: 'function', name: 'files__read_2' })],
        tool_choice: { type: 'function', name: 'files__read_2' },
      });

      const responseTransform = config.transformResponse({
        reqId: 9401,
        responseHeaders: { 'content-type': contentType },
      });
      expect(responseTransform).not.toBeNull();
      const chunks: Buffer[] = [];
      responseTransform.on('data', (chunk: Buffer) => chunks.push(chunk));
      const completed = new Promise<void>((resolve, reject) => {
        responseTransform.once('end', resolve);
        responseTransform.once('error', reject);
      });
      const upstreamResponse = { output: [{
        type: 'function_call', name: 'files__read_2', call_id: 'call_read', arguments: '{}',
      }] };
      const wire = contentType === 'text/event-stream'
        ? 'data: ' + JSON.stringify({ type: 'response.completed', response: upstreamResponse }) + '\n\n'
        : JSON.stringify(upstreamResponse);
      responseTransform.end(wire);
      await completed;
      const transformed = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(contentType === 'text/event-stream' ? transformed.trim().slice(6) : transformed);
      const output = contentType === 'text/event-stream' ? parsed.response.output : parsed.output;
      expect(output[0]).toMatchObject({
        type: 'function_call', namespace: 'files', name: 'read', call_id: 'call_read',
      });
    } finally {
      host.unregister('session-grok-47');
      clearSessionProvider('session-grok-47');
      setXdGatewayModels([]);
    }
  });

  it('normalizes interleaved DeepSeek V4.1 Responses history but preserves compact', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'deepseek/deepseek-v4.1-flash';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-deepseek-41', 'thread-deepseek-41', 'PRODUCT_PROMPT');
    setSessionProvider('session-deepseek-41', 'xd');
    try {
      const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
      const calls = [
        { type: 'function_call', name: 'first', call_id: 'call_1', arguments: '{}' },
        { type: 'function_call', name: 'second', call_id: 'call_2', arguments: '{}' },
      ];
      const outputs = [
        { type: 'function_call_output', call_id: 'call_1', output: 'first result' },
        { type: 'function_call_output', call_id: 'call_2', output: 'second result' },
      ];
      const developer = { type: 'message', role: 'developer', content: 'context' };
      const input = [...calls, outputs[0], developer, outputs[1]];
      const expectedInput = [...calls, ...outputs, developer];
      for (const url of ['/responses', '/responses/compact']) {
        let current: unknown = { model, input };
        const ctx = {
          reqId: url === '/responses' ? 9402 : 9403,
          method: 'POST',
          url,
          upstreamBase: XD_GATEWAY_BASE_URL + '/v1',
          headers: { 'thread-id': 'thread-deepseek-41' },
        };
        for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
        expect(current).toMatchObject({ input: url === '/responses' ? expectedInput : input });
      }
    } finally {
      host.unregister('session-deepseek-41');
      clearSessionProvider('session-deepseek-41');
      setXdGatewayModels([]);
    }
  });

  it.each(['x-ai-grok/grok-4.7', 'deepseek/deepseek-v4.1-flash'])(
    'keeps namespace tool choices narrowed for %s', async (model) => {
      const host = await freshCodexProxyHost();
      const { setXdGatewayModels } = await import('../active-catalog.js');
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      setXdGatewayModels([{ id: model, agents: ['codex'] }]);
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      host.registerComposed('session-choice', 'thread-choice', 'PRODUCT_PROMPT');
      setSessionProvider('session-choice', 'xd');
      try {
        const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
        let current: unknown = {
          model,
          tools: [{ type: 'namespace', name: 'files', tools: [
            { type: 'function', name: 'read', parameters: { type: 'object' } },
            { type: 'function', name: 'write', parameters: { type: 'object' } },
          ] }],
          tool_choice: {
            type: 'allowed_tools', mode: 'required',
            tools: [{ type: 'function', namespace: 'files', name: 'read' }],
          },
        };
        const ctx = {
          reqId: 9404, method: 'POST', url: '/responses',
          upstreamBase: XD_GATEWAY_BASE_URL + '/v1',
          headers: { 'thread-id': 'thread-choice' },
        };
        for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
        expect(current).toMatchObject({
          tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'files__read' }] },
        });

        const responseTransform = config.transformResponse({
          reqId: 9404, responseHeaders: { 'content-type': 'application/json' },
        });
        const chunks: Buffer[] = [];
        responseTransform.on('data', (chunk: Buffer) => chunks.push(chunk));
        const completed = new Promise<void>((resolve, reject) => {
          responseTransform.once('end', resolve);
          responseTransform.once('error', reject);
        });
        responseTransform.end(JSON.stringify({ output: [
          { type: 'function_call', name: 'files__read', call_id: 'read', arguments: '{}' },
          { type: 'function_call', name: 'files__write', call_id: 'write', arguments: '{}' },
        ] }));
        await completed;
        const output = JSON.parse(Buffer.concat(chunks).toString('utf8')).output;
        expect(output[0]).toMatchObject({ namespace: 'files', name: 'read' });
        expect(output[1]).toMatchObject({ name: 'files__write' });
        expect(output[1]).not.toHaveProperty('namespace');
      } finally {
        host.unregister('session-choice');
        clearSessionProvider('session-choice');
        setXdGatewayModels([]);
      }
    },
  );

  it.each(['x-ai-grok/grok-4.7', 'deepseek/deepseek-v4.1-flash'])(
    'does not apply XD namespace lowering to another provider or endpoint for %s', async (model) => {
      const host = await freshCodexProxyHost();
      const { buildUserProvider } = await import('@cindy/model-providers');
      const { setCustomProviders, setXdGatewayModels } = await import('../active-catalog.js');
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      setXdGatewayModels([{ id: model, agents: ['codex'] }]);
      setCustomProviders([buildUserProvider({
        id: 'same-endpoint-provider', name: 'Other provider',
        runtimes: { codex: {
          baseUrl: XD_GATEWAY_BASE_URL + '/v1', wireProtocol: 'openai-responses',
          models: [{ id: model, name: 'Same model' }],
        } },
      })]);
      mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
        url: 'http://127.0.0.1:43210',
        dispose: vi.fn(async () => undefined),
      });
      await host.ensureCodexProxyReady();
      host.registerComposed('session-scope', 'thread-scope', 'PRODUCT_PROMPT');
      try {
        const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
        const tools = [{ type: 'namespace', name: 'files', tools: [
          { type: 'function', name: 'read', parameters: { type: 'object' } },
        ] }];
        const cases = [
          { provider: 'same-endpoint-provider', upstream: XD_GATEWAY_BASE_URL + '/v1' },
          { provider: 'same-endpoint-provider', upstream: undefined },
          { provider: 'xd', upstream: 'https://other-gateway.invalid/v1' },
          { provider: 'xd', upstream: XD_GATEWAY_BASE_URL + '/v1/other' },
          { provider: 'xd', upstream: XD_GATEWAY_BASE_URL + '/v1?route=other' },
        ];
        for (const [index, testCase] of cases.entries()) {
          setSessionProvider('session-scope', testCase.provider);
          let current: unknown = { model, tools };
          const ctx = {
            reqId: 9410 + index, method: 'POST', url: '/responses',
            upstreamBase: testCase.upstream,
            headers: { 'thread-id': 'thread-scope' },
          };
          for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
          expect(current).toMatchObject({ model, tools });
        }
      } finally {
        host.unregister('session-scope');
        clearSessionProvider('session-scope');
        setCustomProviders([]);
        setXdGatewayModels([]);
      }
    },
  );

  it.each([
    { auth: 'env-key', provider: 'openai' },
    { auth: 'provider-oauth', provider: 'xai' },
  ] as const)('lowers Grok tools when $provider falls back to XD under $auth', async ({ auth, provider }) => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'x-ai-grok/grok-4.7';
    setXdGatewayModels([{ id: model, agents: ['codex'] }]);
    host.setCodexProxyAuthInjection(auth);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-fallback', 'thread-fallback', 'PRODUCT_PROMPT');
    setSessionProvider('session-fallback', provider);
    try {
      const config = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
      let current: unknown = { model, tools: [{ type: 'namespace', name: 'files', tools: [
        { type: 'function', name: 'read', parameters: { type: 'object' } },
      ] }] };
      const ctx = {
        reqId: 9420, method: 'POST', url: '/responses', upstreamBase: XD_GATEWAY_BASE_URL + '/v1',
        headers: { 'thread-id': 'thread-fallback' },
      };
      for (const transform of config.transformRequest) current = transform(current, ctx) ?? current;
      expect(current).toMatchObject({ tools: [expect.objectContaining({ type: 'function', name: 'files__read' })] });
    } finally {
      host.unregister('session-fallback');
      clearSessionProvider('session-fallback');
      setXdGatewayModels([]);
    }
  });

  it('drops Codex namespace tools for XD Gateway Grok models', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xd-grok', 'thread-xd-grok', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-grok', 'xd');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
          { type: 'web_search', external_web_access: true },
        ],
        tool_choice: { type: 'namespace', name: 'multi_agent_v1' },
        parallel_tool_calls: false,
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-grok' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toEqual({
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'web_search' },
        ],
        tool_choice: 'none',
        parallel_tool_calls: false,
      });
    } finally {
      clearSessionProvider('session-xd-grok');
      setXdGatewayModels([]);
    }
  });

  it('still sanitizes implicit-session Grok namespace tools while the gateway catalog is non-authoritative', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels, markXdGatewayModelAccessUnknown } = await import('../active-catalog.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([]);
    markXdGatewayModelAccessUnknown();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xd-grok-implicit', 'thread-xd-grok-implicit', 'PRODUCT_PROMPT');
    clearSessionProvider('session-xd-grok-implicit');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-grok-implicit' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        model: 'x-ai/grok-4.5',
        tools: [{ type: 'function', name: 'exec_command' }],
      });
    } finally {
      clearSessionProvider('session-xd-grok-implicit');
      setXdGatewayModels([], { authoritative: false });
    }
  });

  it('sanitizes out-of-scope x-ai/grok tools even when the session belongs to a non-xd provider', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }], { authoritative: true });
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-grok-fallback', 'thread-xai-grok-fallback', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-grok-fallback', 'xai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xai-grok-fallback' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        model: 'x-ai/grok-4.5',
        tools: [{ type: 'function', name: 'exec_command' }],
      });
    } finally {
      clearSessionProvider('session-xai-grok-fallback');
      setXdGatewayModels([]);
    }
  });

  it('cleans Grok namespace tools for a built-in openai session under env-key (passthrough to XD)', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }], { authoritative: true });
    host.setCodexProxyAuthInjection('env-key');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-openai-envkey', 'thread-openai-envkey', 'PRODUCT_PROMPT');
    setSessionProvider('session-openai-envkey', 'openai');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-openai-envkey' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        model: 'x-ai/grok-4.5',
        tools: [{ type: 'function', name: 'exec_command' }],
      });
    } finally {
      clearSessionProvider('session-openai-envkey');
      setXdGatewayModels([]);
    }
  });

  it('drops Grok search when live web access is explicitly disabled', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xd-grok-no-live-search', 'thread-xd-grok-no-live-search', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-grok-no-live-search', 'xd');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'exec_command' },
          { type: 'web_search', external_web_access: false },
        ],
        tool_choice: { type: 'web_search' },
        parallel_tool_calls: true,
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-grok-no-live-search' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toEqual({
        model: 'x-ai/grok-4.5',
        tools: [{ type: 'function', name: 'exec_command' }],
        tool_choice: 'none',
        parallel_tool_calls: true,
      });
    } finally {
      clearSessionProvider('session-xd-grok-no-live-search');
      setXdGatewayModels([]);
    }
  });

  it('removes Grok tool controls when every declared tool is unsupported', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xd-grok-no-tools', 'thread-xd-grok-no-tools', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-grok-no-tools', 'xd');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }],
        tool_choice: 'none',
        parallel_tool_calls: false,
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-grok-no-tools' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toEqual({ model: 'x-ai/grok-4.5' });
    } finally {
      clearSessionProvider('session-xd-grok-no-tools');
      setXdGatewayModels([]);
    }
  });

  it('preserves surviving allowed_tools choices after Grok sanitization', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xd-grok-allowed-tools', 'thread-xd-grok-allowed-tools', 'PRODUCT_PROMPT');
    setSessionProvider('session-xd-grok-allowed-tools', 'xd');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'read_file' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
        tool_choice: {
          type: 'allowed_tools',
          mode: 'required',
          tools: [
            { type: 'function', name: 'read_file' },
            { type: 'namespace', name: 'multi_agent_v1' },
          ],
        },
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xd-grok-allowed-tools' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [{ type: 'function', name: 'read_file' }],
        tool_choice: {
          type: 'allowed_tools',
          mode: 'required',
          tools: [{ type: 'function', name: 'read_file' }],
        },
      });
    } finally {
      clearSessionProvider('session-xd-grok-allowed-tools');
      setXdGatewayModels([]);
    }
  });

  it('sanitizes XD Gateway Grok namespace tools when parent session is on a different provider', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-default', 'thread-default', 'PRODUCT_PROMPT');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'read_file' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
        tool_choice: 'auto',
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-default' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [{ type: 'function', name: 'read_file' }],
      });
    } finally {
      clearSessionProvider('session-default');
      setXdGatewayModels([]);
    }
  });

  it('still cleans XD Gateway Grok tools on an implicit session even when a non-xd provider lists the same id', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders, setXdGatewayModels } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    setXdGatewayModels([{ id: 'x-ai/grok-4.5', agents: ['codex'] }]);
    setCustomProviders([
      buildUserProvider({
        id: 'grok-alias-provider',
        name: 'Grok Alias Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://grok-alias.example/v1',
            wireProtocol: 'openai-responses',
            models: [{ id: 'x-ai/grok-4.5', name: 'Grok 4.5' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => null);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-implicit-alias', 'thread-implicit-alias', 'PRODUCT_PROMPT');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'x-ai/grok-4.5',
        tools: [
          { type: 'function', name: 'read_file' },
          { type: 'namespace', name: 'multi_agent_v1', tools: [] },
        ],
        tool_choice: { type: 'namespace', name: 'multi_agent_v1' },
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-implicit-alias' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toMatchObject({
        tools: [{ type: 'function', name: 'read_file' }],
        tool_choice: 'none',
      });
    } finally {
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
      setXdGatewayModels([]);
    }
  });

  it('normalizes requests to ByteDance Seed Responses capabilities', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    setXdGatewayModels([{ id: 'bytedance-seed/seed-2.1-pro', name: 'Fixture', agents: ['codex'], efforts: ['high'] }]);
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-seed', 'thread-seed', 'PRODUCT_PROMPT');
    setSessionProvider('session-seed', 'xd');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'function', name: 'write_stdin' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'close_agent' }] },
        { type: 'web_search', external_web_access: true },
        { type: 'image_generation' },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier answer' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '' }] },
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: '' },
            { type: 'output_text', text: 'non-empty remainder' },
          ],
        },
        { type: 'reasoning', summary: [], content: null },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-seed' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'bytedance-seed/seed-2.1-pro',
      reasoning: { effort: 'high' },
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'function', name: 'write_stdin' },
        { type: 'function', name: 'multi_agent_v1__close_agent' },
        { type: 'web_search' },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'earlier answer' }],
        },
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'non-empty remainder' }],
        },
        { type: 'reasoning', summary: [], content: null },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ],
    });

    let summaryOnlyReasoning: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      reasoning: { summary: 'auto' },
    };
    for (const transform of transforms) {
      const next = transform(summaryOnlyReasoning, ctx);
      if (next !== null && next !== undefined) summaryOnlyReasoning = next;
    }
    expect(summaryOnlyReasoning).toEqual({ model: 'bytedance-seed/seed-2.1-pro' });

    clearSessionProvider('session-seed');
    setXdGatewayModels([]);
  });

  it('normalizes custom Volcengine Ark Responses routes regardless of the model alias', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'custom-volcengine',
        name: 'Custom Volcengine',
        runtimes: {
          codex: {
            baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
            models: [{ id: 'production-deployment', name: 'Production Deployment', reasoning: true, reasoningEfforts: ['high'] }],
          },
        },
      }),
    ]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-custom-volcengine', 'thread-custom-volcengine', 'PRODUCT_PROMPT');
    setSessionProvider('session-custom-volcengine', 'custom-volcengine');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'production-deployment',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'namespace', name: 'mcp__example', tools: [{ type: 'function', name: 'read' }] },
        { type: 'web_search', external_web_access: true },
      ],
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier' }] },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-custom-volcengine' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'production-deployment',
      reasoning: { effort: 'high' },
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'function', name: 'mcp__example__read' },
        { type: 'web_search' },
      ],
      input: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'earlier' }],
        },
      ],
    });

    clearSessionProvider('session-custom-volcengine');
    setCustomProviders([]);
  });

  it('does not apply the Seed fallback to non-Ark Volces Responses routes', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'custom-volces',
        name: 'Custom Volces',
        runtimes: {
          codex: {
            baseUrl: 'https://gateway.volces.com/api/v3',
            models: [{ id: 'production-deployment', name: 'Production Deployment', reasoning: true, reasoningEfforts: ['high'] }],
          },
        },
      }),
    ]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-custom-volces', 'thread-custom-volces', 'PRODUCT_PROMPT');
    setSessionProvider('session-custom-volces', 'custom-volces');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const original = {
      model: 'production-deployment',
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'namespace', name: 'mcp__example', tools: [{ type: 'function', name: 'read' }] },
        { type: 'web_search', external_web_access: true },
      ],
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'earlier' }] },
      ],
    };
    let current: unknown = original;
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-custom-volces' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual(original);

    clearSessionProvider('session-custom-volces');
    setCustomProviders([]);
  });

  it('recognizes Volcengine native doubao Seed model IDs without route metadata', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'doubao-seed-2-1-pro-260628',
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'namespace', name: 'mcp__example', tools: [{ type: 'function', name: 'read' }] },
      ],
      input: 'hello',
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'doubao-seed-2-1-pro-260628',
      tools: [{ type: 'function', name: 'exec_command' }, { type: 'function', name: 'mcp__example__read' }],
      input: 'hello',
    });
  });

  it('removes Seed tool controls when every declared tool is unsupported', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: 'hello',
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'bytedance-seed/seed-2.1-pro',
      input: 'hello',
    });
  });

  it('drops Seed web search when Codex explicitly disables live web access', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'web_search', external_web_access: false },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: 'hello',
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [{ type: 'function', name: 'exec_command' }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: 'hello',
    });
  });

  it('resets a Seed tool choice that references a filtered tool', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'image_generation' },
      ],
      tool_choice: { type: 'image_generation' },
      parallel_tool_calls: false,
      input: 'hello',
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [{ type: 'function', name: 'exec_command' }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      input: 'hello',
    });
  });

  it('keeps a Seed tool choice that references a retained function', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [
        { type: 'function', name: 'exec_command' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [] },
      ],
      tool_choice: { type: 'function', name: 'exec_command' },
      parallel_tool_calls: false,
      input: 'hello',
    };
    const ctx = { method: 'POST', url: '/responses', headers: {} };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'bytedance-seed/seed-2.1-pro',
      tools: [{ type: 'function', name: 'exec_command' }],
      tool_choice: { type: 'function', name: 'exec_command' },
      parallel_tool_calls: false,
      input: 'hello',
    });
  });

  it('keeps Codex namespace tools for non-xAI requests', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-openai', 'thread-openai', 'PRODUCT_PROMPT');
    setSessionProvider('session-openai', 'openai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'gpt-5.4',
      tools: [
        { type: 'function', name: 'read_file' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'close_agent' }] },
        { type: 'image_generation' },
        { type: 'web_search', external_web_access: true, search_context_size: 'medium' },
      ],
      input: [
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
        { role: 'user', content: 'hello' },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-openai' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'gpt-5.4',
      tools: [
        { type: 'function', name: 'read_file' },
        { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'close_agent' }] },
        { type: 'image_generation' },
        { type: 'web_search', external_web_access: true, search_context_size: 'medium' },
      ],
      input: [
        { type: 'image_generation_call', id: 'ig_1', result: 'data:image/png;base64,xxx' },
        { role: 'user', content: 'hello' },
      ],
    });
    clearSessionProvider('session-openai');
  });

  it.each([
    'https://api.minimaxi.com/v1',
    'https://api.minimax.io/v1/',
  ])('normalizes MiniMax Responses effort and replayed Codex tools for %s', async (baseUrl) => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'renamed-minimax',
        name: 'My MiniMax',
        runtimes: {
          codex: {
            baseUrl,
            models: [{ id: 'MiniMax-M3', name: 'MiniMax M3', reasoning: true, reasoningEfforts: ['high'] }],
          },
        },
      }),
    ]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-minimax', 'thread-minimax', 'PRODUCT_PROMPT');
    setSessionProvider('session-minimax', 'renamed-minimax');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const collaboration = { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task' }] };
    const historical = { type: 'additional_tools', role: 'developer', id: 'old-tools', tools: [collaboration] };
    const user = { role: 'user', content: 'hello' };
    let current: unknown = {
      model: 'MiniMax-M3',
      reasoning: { effort: 'xhigh', summary: 'auto' },
      tools: [collaboration],
      input: [historical, user],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-minimax' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'MiniMax-M3',
      reasoning: { effort: 'high' },
      tools: [collaboration],
      input: [{ ...historical, tools: [] }, user],
    });

    let supportedEffort: unknown = {
      model: 'MiniMax-M3',
      reasoning: { effort: 'high', summary: 'auto' },
      input: [{ role: 'user', content: 'hello' }],
    };
    for (const transform of transforms) {
      const next = transform(supportedEffort, ctx);
      if (next !== null && next !== undefined) supportedEffort = next;
    }
    expect(supportedEffort).toEqual({
      model: 'MiniMax-M3',
      reasoning: { effort: 'high' },
      input: [{ role: 'user', content: 'hello' }],
    });
    clearSessionProvider('session-minimax');
    setCustomProviders([]);
  });

  it.each([
    ['https://example.com/v1', true],
    ['https://api.openai.com/v1', false],
    ['https://chatgpt.com/backend-api/codex', false],
  ] as const)('scopes replayed tool deduplication to third-party Codex Responses at %s', async (upstreamBase, deduplicate) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const tool = { type: 'function', name: 'exec', parameters: { type: 'object' } };
    const inline = { type: 'additional_tools', role: 'developer', tools: [tool] };
    const body = { model: 'k3.1-pro', tools: [tool], input: [inline] };
    const ctx = { method: 'POST', url: '/responses', headers: {}, upstreamBase, reqId: 31 };
    let current: unknown = body;
    for (const transform of transforms) current = transform(current, ctx) ?? current;
    expect(current).toMatchObject({ tools: [tool], input: [{ ...inline, tools: deduplicate ? [] : [tool] }] });
  });

  it('keeps xhigh effort for non-MiniMax custom Responses providers', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'custom-responses',
        name: 'Custom Responses',
        runtimes: {
          codex: {
            baseUrl: 'https://example.com/v1',
            models: [{ id: 'custom-model', name: 'Custom Model', reasoning: true, reasoningEfforts: ['xhigh'] }],
          },
        },
      }),
    ]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-custom', 'thread-custom', 'PRODUCT_PROMPT');
    setSessionProvider('session-custom', 'custom-responses');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const original = {
      model: 'custom-model',
      reasoning: { effort: 'xhigh', summary: 'auto' },
      input: [{ role: 'user', content: 'hello' }],
    };
    let current: unknown = original;
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-custom' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual(original);
    clearSessionProvider('session-custom');
    setCustomProviders([]);
  });

  it('strips reasoning for xAI Codex models that do not support reasoning', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-fast', 'thread-xai-fast', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-fast', 'xai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'xai/grok-code-fast',
      instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
      reasoning: { effort: 'high', summary: 'auto' },
      input: [
        { type: 'reasoning', encrypted_content: 'gAAA' },
        { role: 'user', content: 'hello' },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-xai-fast' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'grok-code-fast',
      input: [
        { type: 'message', role: 'system', content: 'BASE_PROMPT\n\nPRODUCT_PROMPT' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    });
    clearSessionProvider('session-xai-fast');
  });

  it('conservatively strips reasoning for unknown xAI Codex models', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-unknown', 'thread-xai-unknown', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-unknown', 'xai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    let current: unknown = {
      model: 'xai/grok-future',
      instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
      reasoning: { effort: 'high', summary: 'auto' },
      input: [
        { type: 'reasoning', encrypted_content: 'gAAA' },
        { role: 'user', content: 'hello' },
      ],
    };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-xai-unknown' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual({
      model: 'grok-future',
      tools: [{ type: 'x_search' }],
      input: [
        { type: 'message', role: 'system', content: 'BASE_PROMPT\n\nPRODUCT_PROMPT' },
        { type: 'message', role: 'user', content: 'hello' },
      ],
    });
    clearSessionProvider('session-xai-unknown');
  });

  it('normalizes implicit-source xAI Codex requests before forwarding', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { setActiveCatalog, setXaiDiscoveredModels } = await import('../active-catalog.js');
    const { clearSessionProvider } = await import('../session-provider-store.js');
    setActiveCatalog(BUNDLED_CATALOG);
    setXaiDiscoveredModels([{ id: 'xai/grok-code-fast' }]);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-implicit', 'thread-xai-implicit', 'PRODUCT_PROMPT');
    clearSessionProvider('session-xai-implicit');

    try {
      const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
      let current: unknown = {
        model: 'xai/grok-code-fast',
        instructions: 'BASE_PROMPT\n\nPRODUCT_PROMPT',
        reasoning: { effort: 'high', summary: 'auto' },
        input: [
          { type: 'reasoning', encrypted_content: 'gAAA' },
          { role: 'user', content: 'hello' },
        ],
      };
      const ctx = {
        method: 'POST',
        url: '/responses',
        headers: { 'thread-id': 'thread-xai-implicit' },
      };
      for (const transform of transforms) {
        const next = transform(current, ctx);
        if (next !== null && next !== undefined) current = next;
      }

      expect(current).toEqual({
        model: 'grok-code-fast',
        input: [
          { type: 'message', role: 'system', content: 'BASE_PROMPT\n\nPRODUCT_PROMPT' },
          { type: 'message', role: 'user', content: 'hello' },
        ],
      });
    } finally {
      setXaiDiscoveredModels(null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('leaves non-xai/ bodies untouched in explicit xAI sessions (transform 与路由 scope 门同源, #890 review)', async () => {
    const host = await freshCodexProxyHost();
    const { setXdGatewayModels } = await import('../active-catalog.js');
    setXdGatewayModels([{ id: 'gpt-5.5', name: 'Fixture', agents: ['codex'], efforts: ['high'] }]);
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-foreign', 'thread-xai-foreign', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-foreign', 'xai');

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    const original = {
      model: 'gpt-5.5',
      instructions: 'BASE_PROMPT',
      reasoning: { effort: 'high', summary: 'auto' },
      input: [{ role: 'user', content: 'hello' }],
    };
    let current: unknown = original;
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-xai-foreign' },
    };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }

    expect(current).toEqual(original);
    clearSessionProvider('session-xai-foreign');
    setXdGatewayModels([]);
  });

  it('restores native search when provider-oauth foreign-model fallback lands on Gateway', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-xai-search-fallback', 'thread-xai-search-fallback', 'PRODUCT_PROMPT');
    setSessionProvider('session-xai-search-fallback', 'xai');
    host.setCodexProxyAuthInjection('provider-oauth');
    host.setCodexProxyGatewayKeyReader(() => 'gw-key');

    const proxyOptions = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
    const transforms = proxyOptions?.transformRequest ?? [];
    const routingTransform = proxyOptions?.routingTransform;
    const current: Record<string, unknown> = { model: 'gpt-5.6-sol' };
    const ctx = {
      method: 'POST',
      url: '/responses',
      headers: { 'thread-id': 'thread-xai-search-fallback' },
    };
    let transformed: unknown = current;
    for (const transform of transforms) {
      const next = transform(transformed, ctx);
      if (next !== null && next !== undefined) transformed = next;
    }

    expect(transformed).toEqual({
      model: 'gpt-5.6-sol',
      tools: [{ type: 'web_search' }],
    });
    expect(routingTransform(current, ctx)).toEqual({
      headerOverride: { authorization: 'Bearer gw-key' },
    });

    host.clearCodexProxyAuthInjection();
    host.setCodexProxyGatewayKeyReader(() => null);
    clearSessionProvider('session-xai-search-fallback');
  });

  it('dumps transformed request bodies when the debug env gate is enabled', async () => {
    process.env.XDT_CODEX_PROXY_DUMP_TRANSFORMED_BODY = '1';
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const injectedBody = {
      instructions: 'base\n\nPRODUCT_PROMPT',
      output_config: { type: 'json' },
      input: [{ role: 'developer', content: 'codex scaffolding' }],
    };
    const transformedBody = {
      instructions: 'base\n\nPRODUCT_PROMPT',
      input: [{ role: 'developer', content: 'codex scaffolding' }],
    };
    mockState.injectionTransform.mockReturnValueOnce(injectedBody);
    mockState.stripNonAnthropicFields.mockReturnValueOnce(transformedBody);

    await host.ensureCodexProxyReady();

    const transforms = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.transformRequest ?? [];
    expect(transforms).toHaveLength(36);
    const ctx = {
      method: 'POST',
      url: '/v1/responses',
      headers: { 'Thread-ID': 'thread-1' },
    };
    let current: unknown = { instructions: 'base' };
    for (const transform of transforms) {
      const next = transform(current, ctx);
      if (next !== null && next !== undefined) current = next;
    }
    expect(current).toBe(transformedBody);

    const dumpDir = path.join(tempDir, 'codex-proxy-dumps');
    const files = fs.readdirSync(dumpDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^thread-1-\d+\.json$/);

    const dump = JSON.parse(fs.readFileSync(path.join(dumpDir, files[0]), 'utf8'));
    expect(dump).toMatchObject({
      threadId: 'thread-1',
      method: 'POST',
      url: '/v1/responses',
      body: transformedBody,
    });
  });

  it('attributes a downshift denial only to the latest rejected root request', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
    await host.ensureCodexProxyReady();
    host.registerComposed('session', 'root', '');
    host.registerChildThread('root', 'child');
    const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
    const request = async (thread: string, kind = 'compaction', trigger = 'auto') => {
      const headers = { 'thread-id': thread, 'x-codex-turn-metadata': JSON.stringify({
        thread_id: thread, turn_id: 'turn', request_kind: kind,
        compaction: { trigger, reason: 'model_downshift', phase: 'pre_turn' },
      }) };
      await proxy.routingTransform({ model: 'old/large' }, { url: '/v1/responses', method: 'POST', reqId: 1, headers });
      return (status: number) => proxy.responseObserver({ status, reqId: 1, method: 'POST', url: '/v1/responses',
        requestHeaders: headers, responseHeaders: {}, requestBody: Buffer.from('{"model":"wire-alias"}'), upstreamBase: 'https://example.invalid' });
    };
    const observed = () => host.getRejectedCodexDownshiftModel('session', 'root', 'turn');
    const compact = await request('root');
    expect(observed()).toBeUndefined();
    compact(403);
    expect(observed()).toEqual({ model: 'old/large', transport: 'http' });
    expect(host.getRejectedCodexDownshiftModel('session', 'root', 'other-turn')).toBeUndefined();
    expect(host.getRejectedCodexDownshiftModel('other-session', 'root', 'turn')).toBeUndefined();
    (await request('child'))(403);
    expect(host.getRejectedCodexDownshiftModel('session', 'child', 'turn')).toBeUndefined();
    expect(observed()).toEqual({ model: 'old/large', transport: 'http' });
    (await request('root', 'turn'))(403);
    compact(403);
    expect(observed()).toBeUndefined();
    (await request('root', 'compaction', 'manual'))(403);
    expect(observed()).toBeUndefined();
    for (const status of [200, 401, 407, 503]) {
      (await request('root'))(status);
      expect(observed()).toBeUndefined();
    }
    const pending = await request('root');
    host.unregister('session');
    host.registerComposed('session', 'root', '');
    pending(403);
    expect(observed()).toBeUndefined();
  });

  it.each(['openai-chat', 'anthropic-messages', 'native-chat'] as const)(
    'attributes only an explicit model rejection through the %s bridge',
    async protocol => {
      const host = await freshCodexProxyHost();
      const proxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const chat = await vi.importActual<typeof import('@cindy/responses-chat-bridge')>('@cindy/responses-chat-bridge');
      const anthropic = await vi.importActual<typeof import('@cindy/responses-anthropic-bridge')>('@cindy/responses-anthropic-bridge');
      const native = await vi.importActual<typeof import('../pi-provider-transport.js')>('../pi-provider-transport.js');
      const { buildUserProvider } = await import('@cindy/model-providers');
      const { setCustomProviders } = await import('../active-catalog.js');
      const { setCustomProviderKeyReader } = await import('../provider-route.js');
      const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
      const upstreamPaths: string[] = [];
      const errors = [
        { code: 'user_model_access_denied', message: 'user not allowed to access model' },
        { code: 'permission_error', message: 'generic permission failure'.repeat(1_000) },
        { code: 'context_length_exceeded', message: 'private context fixture' },
      ];
      const upstream = createServer(async (req, res) => {
        for await (const chunk of req) void chunk;
        const error = errors[upstreamPaths.length];
        upstreamPaths.push(req.url ?? '');
        const contextRejection = error?.code === 'context_length_exceeded';
        res.writeHead(contextRejection ? 400 : 403, { 'content-type': 'application/json' })
          .end(JSON.stringify(contextRejection ? error : { error }));
      });
      await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
      try {
        const wireProtocol = protocol === 'anthropic-messages' ? protocol : 'openai-chat';
        const provider = buildUserProvider({
          id: 'downshift-bridge', name: 'Bridge',
          runtimes: { codex: {
            wireProtocol, baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
            models: [{ id: 'old/large', name: 'Old model' }],
          } },
        });
        if (protocol === 'openai-chat') provider.routing.codex!.requestPath = '/custom-chat';
        if (protocol === 'native-chat') provider.models.codex![0]!.api = 'openai-completions';
        setCustomProviders([provider]);
        setCustomProviderKeyReader(() => 'fixture-key');
        setSessionProvider('bridge-session', provider.id);
        host.registerComposed('bridge-session', 'bridge-root', '');
        host.setCodexProxyAuthInjection('env-key');
        mockState.createAnthropicCompatProxy.mockImplementationOnce(proxy.createAnthropicCompatProxy);
        if (protocol === 'anthropic-messages') {
          vi.mocked(createResponsesAnthropicHandler).mockImplementation(anthropic.createResponsesAnthropicHandler);
        } else {
          vi.mocked(createResponsesChatHandler).mockImplementation(chat.createResponsesChatHandler);
        }
        if (protocol === 'native-chat') {
          vi.mocked(createPiProviderFetch).mockImplementation(native.createPiProviderFetch);
          vi.mocked(handlePiProviderRequest).mockImplementation(native.handlePiProviderRequest);
        }
        await host.ensureCodexProxyReady();
        const send = async (turn: string) => {
          const response = await fetch(`${host.getCodexProxyEndpoint()}/responses`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json', 'thread-id': 'bridge-root',
              'x-codex-turn-metadata': JSON.stringify({
                thread_id: 'bridge-root', turn_id: turn, request_kind: 'compaction',
                compaction: { trigger: 'auto', reason: 'model_downshift', phase: 'pre_turn' },
              }),
            },
            body: JSON.stringify({ model: 'old/large', input: [{ role: 'user', content: 'continue' }], stream: false }),
          });
          return { status: response.status, body: await response.text() };
        };
        const first = await send('denied');
        expect(first.body).toContain(protocol === 'native-chat' ? 'HTTP 403' : 'user_model_access_denied');
        expect(host.getRejectedCodexDownshiftModel('bridge-session', 'bridge-root', 'denied'))
          .toMatchObject({ model: 'old/large', transport: 'bridge' });
        const second = await send('generic');
        expect(second.status).toBe(protocol === 'native-chat' ? 200 : 403);
        expect(host.getRejectedCodexDownshiftModel('bridge-session', 'bridge-root', 'generic')).toBeUndefined();
        expect(host.getRejectedCodexDownshiftModel('bridge-session', 'bridge-root', 'denied')).toBeUndefined();
        if (protocol === 'native-chat') {
          const context = await send('context');
          expect(context.body).toContain('HTTP 400; category=request_rejected; reason=context_length_exceeded');
          expect(context.body).not.toContain('private context fixture');
          expect(host.getRejectedCodexDownshiftModel('bridge-session', 'bridge-root', 'context')).toBeUndefined();
        }
        const upstreamPath = {
          'openai-chat': '/v1/custom-chat', 'anthropic-messages': '/v1/messages', 'native-chat': '/v1/chat/completions',
        }[protocol];
        expect(upstreamPaths).toEqual(protocol === 'native-chat'
          ? [upstreamPath, upstreamPath, upstreamPath]
          : [upstreamPath, upstreamPath]);
      } finally {
        vi.mocked(createResponsesChatHandler).mockReset();
        vi.mocked(createResponsesAnthropicHandler).mockReset();
        vi.mocked(createPiProviderFetch).mockReset();
        vi.mocked(handlePiProviderRequest).mockReset();
        clearSessionProvider('bridge-session');
        setCustomProviders([]);
        setCustomProviderKeyReader(() => null);
        await host.disposeCodexProxy();
        upstream.closeAllConnections();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
      }
    },
  );

  it('sends ordinary custom Codex OpenAI Chat messages with configured output limits', async () => {
    const host = await freshCodexProxyHost();
    const proxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const native = await vi.importActual<typeof import('../pi-provider-transport.js')>('../pi-provider-transport.js');
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const upstreamBodies: Record<string, unknown>[] = [];
    const chatReply = [
      { id: 'fixture-reply', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
      { id: 'fixture-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      upstreamBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(chatReply);
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    try {
      const provider = buildUserProvider({ id: 'output-budget-custom', name: 'Custom Chat', runtimes: {
        codex: {
          wireProtocol: 'openai-chat',
          baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
          models: [
            { id: 'unbounded', name: 'Unbounded', contextWindow: 1_000_000 },
            { id: 'bounded', name: 'Bounded', contextWindow: 1_000_000, maxOutputTokens: 8_192 },
            { id: 'small-context', name: 'Small context', contextWindow: 8_192 },
            { id: 'no-request-budget', name: 'No request budget', contextWindow: 1_000_000, supportsFastMode: true },
          ],
        },
      } });
      for (const model of provider.models.codex!) model.api = 'openai-completions';
      setCustomProviders([provider]);
      setCustomProviderKeyReader(() => 'fixture-key');
      setSessionProvider('output-budget-session', provider.id);
      host.registerComposed('output-budget-session', 'output-budget-thread', '');
      host.setCodexProxyAuthInjection('env-key');
      mockState.createAnthropicCompatProxy.mockImplementationOnce(proxy.createAnthropicCompatProxy);
      vi.mocked(createPiProviderFetch).mockImplementation(native.createPiProviderFetch);
      vi.mocked(handlePiProviderRequest).mockImplementation(native.handlePiProviderRequest);
      await host.ensureCodexProxyReady();

      const send = async (model: string, maxOutputTokens?: number, serviceTier?: string) => {
        const response = await fetch(`${host.getCodexProxyEndpoint()}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': 'output-budget-thread' },
          body: JSON.stringify({
            model,
            input: [{ role: 'user', content: 'Say hello.' }],
            stream: true,
            ...(maxOutputTokens === undefined ? {} : { max_output_tokens: maxOutputTokens }),
            ...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
          }),
        });
        const text = await response.text();
        expect(response.status).toBe(200);
        expect(text).toContain('response.completed');
        expect(text).toContain('ok');
      };

      await send('unbounded', 32_000);
      await send('bounded', 32_000);
      await send('no-request-budget', undefined, 'priority');
      await send('small-context', 32_000);

      expect(upstreamBodies[0].max_completion_tokens ?? upstreamBodies[0].max_tokens).toBe(32_000);
      expect(upstreamBodies[1].max_completion_tokens ?? upstreamBodies[1].max_tokens).toBe(8_192);
      expect(upstreamBodies[3].max_completion_tokens ?? upstreamBodies[3].max_tokens).toBeGreaterThan(0);
      expect(upstreamBodies[3].max_completion_tokens ?? upstreamBodies[3].max_tokens).toBeLessThanOrEqual(8_192);
      expect(upstreamBodies[2]).not.toHaveProperty('max_completion_tokens');
      expect(upstreamBodies[2]).not.toHaveProperty('max_tokens');
      expect(upstreamBodies[2].service_tier).toBe('priority');
    } finally {
      vi.mocked(createPiProviderFetch).mockReset();
      vi.mocked(handlePiProviderRequest).mockReset();
      host.unregister('output-budget-session');
      clearSessionProvider('output-budget-session');
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('sets reasoning_effort to none for GPT-6 Luna Chat tool requests in both native and custom-path Codex bridges', async () => {
    const host = await freshCodexProxyHost();
    const proxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    const chat = await vi.importActual<typeof import('@cindy/responses-chat-bridge')>('@cindy/responses-chat-bridge');
    const native = await vi.importActual<typeof import('../pi-provider-transport.js')>('../pi-provider-transport.js');
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const upstreamBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const chatReply = [
      { id: 'fixture-reply', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
      { id: 'fixture-reply', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      upstreamBodies.push({ url: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(chatReply);
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const runCase = async (providerId: string, threadId: string, requestPath?: string) => {
      const provider = buildUserProvider({ id: providerId, name: providerId, runtimes: {
        codex: {
          wireProtocol: 'openai-chat',
          baseUrl,
          ...(requestPath ? { requestPath } : {}),
          models: [{ id: 'gpt-6-luna', name: 'GPT-6 Luna', ...(requestPath ? { reasoning: true, reasoningEfforts: ['low', 'max'] as const } : {}) }],
        },
      } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      if (requestPath) {
        delete provider.models.codex![0]!.api;
        provider.routing.codex!.requestPath = requestPath;
      } else provider.models.codex![0]!.api = 'openai-completions';
      setCustomProviders([provider]);
      setCustomProviderKeyReader(() => 'fixture-key');
      setSessionProvider(threadId, provider.id);
      host.registerComposed(threadId, threadId, '');
      try {
        const response = await fetch(`${host.getCodexProxyEndpoint()}/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'thread-id': threadId },
          body: JSON.stringify({
            model: 'gpt-6-luna',
            input: [{ role: 'user', content: 'Say hello.' }],
            reasoning: { effort: 'max' },
            tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
            stream: true,
          }),
        });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(text).toContain('response.completed');
      } finally {
        host.unregister(threadId);
        clearSessionProvider(threadId);
      }
    };
    try {
      host.setCodexProxyAuthInjection('env-key');
      mockState.createAnthropicCompatProxy.mockImplementationOnce(proxy.createAnthropicCompatProxy);
      vi.mocked(createResponsesChatHandler).mockImplementation(chat.createResponsesChatHandler);
      vi.mocked(createPiProviderFetch).mockImplementation(native.createPiProviderFetch);
      vi.mocked(handlePiProviderRequest).mockImplementation(native.handlePiProviderRequest);
      await host.ensureCodexProxyReady();
      await runCase('luna-native', 'luna-native-thread');
      await runCase('luna-custom-path', 'luna-custom-path-thread', '/custom/chat/completions');
      expect(upstreamBodies).toHaveLength(2);
      expect(upstreamBodies[0]!.url).toBe('/v1/chat/completions');
      expect(upstreamBodies[0]!.body.reasoning_effort).toBe('none');
      expect(upstreamBodies[1]!.url).toBe('/v1/custom/chat/completions');
      expect(upstreamBodies[1]!.body.reasoning_effort).toBe('none');
    } finally {
      vi.mocked(createResponsesChatHandler).mockReset();
      vi.mocked(createPiProviderFetch).mockReset();
      vi.mocked(handlePiProviderRequest).mockReset();
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('observes non-streaming provider service_tier from upstream responses', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-1', 'thread-1', 'PRODUCT_PROMPT');

    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    expect(observer).toEqual(expect.any(Function));
    const sink = observer({
      reqId: 7,
      method: 'POST',
      url: '/v1/responses',
      upstreamBase: 'https://api.openai.com/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-1' },
      responseHeaders: { 'content-type': 'application/json' },
      requestBody: Buffer.from(JSON.stringify({
        model: 'gpt-5.5',
        service_tier: 'priority',
      })),
    });
    sink?.onData?.(Buffer.from(JSON.stringify({
      id: 'resp_123',
      model: 'gpt-5.5',
      service_tier: 'priority',
    })));
    sink?.onEnd?.();

    expect(mockState.logger.info).toHaveBeenCalledWith(expect.stringContaining('codex provider service tier observed'));
    const line = String(mockState.logger.info.mock.calls.at(-1)?.[0] ?? '');
    expect(line).toMatch(/requestServiceTier\s+:\s+priority/);
    expect(line).toMatch(/upstreamServiceTier\s+:\s+priority/);
    expect(line).toMatch(/responseId\s+:\s+resp_123/);
    expect(line).toMatch(/sessionId\s+:\s+session-1/);
  });

  it('records xAI rate-limit headers from Codex proxy upstream responses', async () => {
    const host = await freshCodexProxyHost();
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    host.registerComposed('session-rate-xai', 'thread-xai', 'PRODUCT_PROMPT');
    setSessionProvider('session-rate-xai', 'xai');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    expect(observer).toEqual(expect.any(Function));
    observer({
      reqId: 9,
      method: 'POST',
      url: '/responses',
      upstreamBase: 'https://api.x.ai/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-xai' },
      outboundHeaders: { authorization: 'Bearer fixture-xai-token' },
      responseHeaders: {
        'content-type': 'application/json',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '88',
        'x-ratelimit-limit-tokens': '1000000',
        'x-ratelimit-remaining-tokens': '900000',
      },
      requestBody: Buffer.from(JSON.stringify({ model: 'grok-4.3' })),
    });

    expect(mockState.recordXaiRateLimitSnapshot).toHaveBeenCalledWith({
      limitRequests: 100,
      remainingRequests: 88,
      limitTokens: 1000000,
      remainingTokens: 900000,
    }, 'xai');
    clearSessionProvider('session-rate-xai');
  });

  it('observes streaming provider service_tier from response.completed SSE', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();

    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    expect(observer).toEqual(expect.any(Function));
    const sink = observer({
      reqId: 8,
      method: 'POST',
      url: '/responses',
      upstreamBase: 'https://api.openai.com/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-stream' },
      responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: Buffer.from(JSON.stringify({
        model: 'gpt-5.5',
        service_tier: 'priority',
        stream: true,
      })),
    });
    sink?.onData?.(Buffer.from([
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_created"}}',
      '',
      'event: response.completed',
      'data: {"type":"response.completed","response":{"id":"resp_done","model":"gpt-5.5","service_tier":"default"}}',
      '',
    ].join('\n')));
    sink?.onEnd?.();

    expect(mockState.logger.info).toHaveBeenCalledWith(expect.stringContaining('codex provider service tier observed'));
    const line = String(mockState.logger.info.mock.calls.at(-1)?.[0] ?? '');
    expect(line).toMatch(/requestServiceTier\s+:\s+priority/);
    expect(line).toMatch(/upstreamServiceTier\s+:\s+default/);
    expect(line).toMatch(/responseId\s+:\s+resp_done/);
    expect(mockState.logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('codex responses SSE stream closed before terminal event'),
    );
  });

  it('logs safe structural diagnostics when a 2xx Responses SSE stream closes before a terminal event', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-sse-drop', 'thread-sse-drop', 'PRODUCT_PROMPT');

    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    const sink = observer({
      reqId: 42,
      method: 'POST',
      url: '/v1/responses',
      upstreamBase: 'https://llm-api.cindy.com.cn/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-sse-drop' },
      responseHeaders: {
        'content-type': 'text/event-stream; charset=utf-8',
        'x-litellm-call-id': 'litellm-call-1',
        'llm_provider-x-aigateway-request-id': 'aigw-req-1',
        'llm_provider-x-request-id': 'upstream-req-1',
        'x-litellm-model-group': 'auto',
        'x-litellm-model-name': 'byok-openai-codex/gpt-6.2-sol',
        'set-cookie': 'SECRET_COOKIE_SHOULD_NOT_LOG',
        authorization: 'Bearer SECRET_TOKEN_SHOULD_NOT_LOG',
      },
      requestBody: Buffer.from(JSON.stringify({ model: 'auto', stream: true })),
    });
    sink?.onData?.(Buffer.from([
      'event: response.created',
      'data: {"type":"response.created","response":{"id":"resp_1"}}',
      '',
      'data: NOT_JSON_SECRET_BODY_1',
      '',
      'data: {"type":"response.output_text.delta","delta":"TRUNCATED_SECRET_TEXT',
    ].join('\n')));
    sink?.onEnd?.();

    expect(mockState.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('codex responses SSE stream closed before terminal event'),
    );
    const line = String(mockState.logger.warn.mock.calls.at(-1)?.[0] ?? '');
    expect(line).toMatch(/reqId\s+:\s+42/);
    expect(line).toMatch(/sessionId\s+:\s+session-sse-drop/);
    expect(line).toMatch(/model\s+:\s+auto/);
    expect(line).toMatch(/frameCount\s+:\s+3/);
    expect(line).toMatch(/parsedJsonFrameCount\s+:\s+1/);
    expect(line).toMatch(/unparsedFrameCount\s+:\s+2/);
    expect(line).toMatch(/hadTrailingIncompleteFrame\s+:\s+true/);
    expect(line).toContain('litellm-call-1');
    expect(line).toContain('aigw-req-1');
    expect(line).toContain('upstream-req-1');
    expect(line).not.toContain('SECRET_COOKIE_SHOULD_NOT_LOG');
    expect(line).not.toContain('SECRET_TOKEN_SHOULD_NOT_LOG');
    expect(line).not.toContain('NOT_JSON_SECRET_BODY_1');
    expect(line).not.toContain('TRUNCATED_SECRET_TEXT');
  });

  it('logs safe structural diagnostics for response.failed and error terminal SSE frames without leaking error messages or secrets', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    host.registerComposed('session-sse-fail', 'thread-sse-fail', 'PRODUCT_PROMPT');

    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    const cases: Array<{
      terminal: 'response.failed' | 'error';
      includeEventLine?: boolean;
      payload: string;
      expectedCode: string;
      expectedType: string;
      expectedUnparsed: number;
      trailingDuplicateTerminal?: boolean;
    }> = [
      {
        terminal: 'response.failed',
        payload: JSON.stringify({
          type: 'response.failed',
          response: {
            id: 'resp_fail_1',
            error: {
              code: 'server_error',
              type: 'stream_error',
              message: 'SECRET_UPSTREAM_MESSAGE_SHOULD_NOT_LOG',
            },
          },
        }),
        expectedCode: 'server_error',
        expectedType: 'stream_error',
        expectedUnparsed: 1,
        trailingDuplicateTerminal: true,
      },
      {
        terminal: 'response.failed',
        includeEventLine: false,
        payload: JSON.stringify({
          type: 'response.failed',
          response: {
            error: {
              code: 500,
              type: 'server_error',
              message: 'SECRET_UPSTREAM_MESSAGE_SHOULD_NOT_LOG',
            },
          },
        }),
        expectedCode: '500',
        expectedType: 'server_error',
        expectedUnparsed: 1,
      },
      {
        terminal: 'error',
        payload: JSON.stringify({
          type: 'error',
          code: 'gateway_stream_abort',
          error: {
            type: 'api_error',
            message: 'SECRET_UPSTREAM_MESSAGE_SHOULD_NOT_LOG',
          },
        }),
        expectedCode: 'gateway_stream_abort',
        expectedType: 'api_error',
        expectedUnparsed: 1,
      },
      {
        terminal: 'response.failed',
        payload: JSON.stringify({
          type: 'response.failed',
          response: {
            error: {
              code: 'freeform secret prompt leak with spaces',
              type: 'bad\nmultiline_secret',
              message: 'SECRET_UPSTREAM_MESSAGE_SHOULD_NOT_LOG',
            },
          },
        }),
        expectedCode: '',
        expectedType: '',
        expectedUnparsed: 1,
      },
      {
        terminal: 'error',
        payload: 'NON_JSON_SECRET_STREAM_ERROR_BODY',
        expectedCode: '',
        expectedType: '',
        expectedUnparsed: 2,
      },
    ];

    for (const tc of cases) {
      mockState.logger.warn.mockClear();
      const sink = observer({
        reqId: 49,
        method: 'POST',
        url: '/v1/responses',
        upstreamBase: 'https://llm-api.cindy.com.cn/v1',
        status: 200,
        requestHeaders: { 'thread-id': 'thread-sse-fail' },
        responseHeaders: {
          'content-type': 'text/event-stream; charset=utf-8',
          'x-litellm-call-id': 'outer-litellm-call-1',
          'llm_provider-x-litellm-call-id': 'inner-litellm-call-1',
          'llm_provider-x-aigateway-request-id': 'aigw-req-fail-1',
          'llm_provider-x-request-id': 'upstream-req-fail-1',
          'set-cookie': 'SECRET_COOKIE_SHOULD_NOT_LOG',
          authorization: 'Bearer SECRET_TOKEN_SHOULD_NOT_LOG',
        },
        requestBody: Buffer.from(JSON.stringify({ model: 'auto', stream: true })),
      });
      const frames = [
        'data: MALFORMED_SSE_SECRET_BODY',
        '',
        'event: response.output_item.added',
        'data: {"type":"response.output_item.added","item":{"type":"custom_tool_call"}}',
        '',
        ...(tc.includeEventLine === false ? [] : [`event: ${tc.terminal}`]),
        `data: ${tc.payload}`,
        '',
        ...(tc.trailingDuplicateTerminal
          ? [`event: ${tc.terminal}`, `data: ${tc.payload}`, '']
          : []),
      ];
      sink?.onData?.(Buffer.from(frames.join('\n')));
      sink?.onEnd?.();

      expect(mockState.logger.warn).toHaveBeenCalledTimes(1);
      const line = String(mockState.logger.warn.mock.calls[0]?.[0] ?? '');
      expect(line).toContain('codex responses SSE stream terminal failure');
      expect(line).not.toContain('codex responses SSE stream closed before terminal event');
      expect(line).toMatch(new RegExp(`terminalEvent\\s+:\\s+${tc.terminal.replace('.', '\\.')}`));
      expect(line).toMatch(/previousEventName\s+:\s+response\.output_item\.added/);
      expect(line).toMatch(/previousEventType\s+:\s+response\.output_item\.added/);
      if (tc.expectedCode) {
        expect(line).toMatch(new RegExp(`errorCode\\s+:\\s+${tc.expectedCode}`));
      } else {
        expect(line).not.toContain('errorCode');
      }
      if (tc.expectedType) {
        expect(line).toMatch(new RegExp(`errorType\\s+:\\s+${tc.expectedType}`));
      } else {
        expect(line).not.toContain('errorType');
      }
      expect(line).not.toContain('freeform secret prompt leak');
      expect(line).not.toContain('multiline_secret');
      expect(line).not.toContain('NON_JSON_SECRET_STREAM_ERROR_BODY');
      expect(line).toMatch(/sessionId\s+:\s+session-sse-fail/);
      expect(line).toMatch(/frameCount\s+:\s+3/);
      expect(line).toMatch(new RegExp(`unparsedFrameCount\\s+:\\s+${tc.expectedUnparsed}`));
      expect(line).toContain('outer-litellm-call-1');
      expect(line).toContain('inner-litellm-call-1');
      expect(line).toContain('aigw-req-fail-1');
      expect(line).toContain('upstream-req-fail-1');
      expect(line).not.toContain('SECRET_UPSTREAM_MESSAGE_SHOULD_NOT_LOG');
      expect(line).not.toContain('MALFORMED_SSE_SECRET_BODY');
      expect(line).not.toContain('SECRET_COOKIE_SHOULD_NOT_LOG');
      expect(line).not.toContain('SECRET_TOKEN_SHOULD_NOT_LOG');
    }
  });

  it('observes terminal failures after large SSE streams without parsing the tail of a skipped frame', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]![0].responseObserver;
    const failure = 'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"SECRET_MESSAGE"}}}\r\n\r\n';
    const delta = 'data: {"type":"response.output_text.delta","delta":"' + ' '.repeat(65536) + '"}\n\n';
    const cases = [
      { chunks: [delta.repeat(32) + failure], skipped: false },
      { chunks: [delta.repeat(31), delta, failure.slice(0, -3), '\n', '\r', '\n'], skipped: false },
      {
        chunks: ['data: ' + '图'.repeat(700000), '\ndata: {"type":"error","code":"false_failure"}\r\n\r', '\n' + failure],
        skipped: true,
      },
    ];
    for (const { chunks, skipped } of cases) {
      mockState.logger.warn.mockClear();
      const sink = observer({
        reqId: 53, method: 'POST', url: '/v1/responses', upstreamBase: 'https://example.test',
        status: 200, requestHeaders: { 'thread-id': 'thread-large' },
        responseHeaders: { 'content-type': 'text/event-stream' },
        requestBody: Buffer.from('{"model":"auto","stream":true}'),
      });
      for (const chunk of chunks) sink?.onData?.(Buffer.from(chunk));
      sink?.onEnd?.();
      const warnings = mockState.logger.warn.mock.calls.map(([line]) => String(line));
      const failures = warnings.filter(line => line.includes('SSE stream terminal failure'));
      expect(warnings.some(line => line.includes('skipped oversized response'))).toBe(skipped);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/errorCode\s+:\s+server_error/);
      expect(warnings.join('\n')).not.toMatch(/SECRET_MESSAGE|false_failure|closed before terminal event/);
    }
  });

  it('does not falsely warn premature close on response.incomplete, compressed streams, or oversized streams', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;

    mockState.logger.warn.mockClear();
    const incompleteSink = observer({
      reqId: 50,
      method: 'POST',
      url: '/v1/responses',
      upstreamBase: 'https://api.openai.com/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-ok' },
      responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: Buffer.from(JSON.stringify({ model: 'gpt-6.2-sol', stream: true })),
    });
    incompleteSink?.onData?.(Buffer.from('event: response.incomplete\ndata: {"type":"response.incomplete"}\n\n'));
    incompleteSink?.onEnd?.();
    expect(mockState.logger.warn).not.toHaveBeenCalled();

    mockState.logger.warn.mockClear();
    const gzSink = observer({
      reqId: 51,
      method: 'POST',
      url: '/v1/responses',
      upstreamBase: 'https://api.openai.com/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-gz' },
      responseHeaders: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
      requestBody: Buffer.from(JSON.stringify({ model: 'gpt-6.2-sol', stream: true })),
    });
    gzSink?.onData?.(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]));
    gzSink?.onEnd?.();
    expect(mockState.logger.warn).not.toHaveBeenCalled();

    mockState.logger.warn.mockClear();
    const bigSink = observer({
      reqId: 52,
      method: 'POST',
      url: '/v1/responses',
      upstreamBase: 'https://api.openai.com/v1',
      status: 200,
      requestHeaders: { 'thread-id': 'thread-big' },
      responseHeaders: { 'content-type': 'text/event-stream' },
      requestBody: Buffer.from(JSON.stringify({ model: 'gpt-6.2-sol', stream: true })),
    });
    bigSink?.onData?.(Buffer.alloc(2 * 1024 * 1024 + 16, 0x20));
    bigSink?.onEnd?.();
    expect(mockState.logger.warn).toHaveBeenCalledTimes(1);
    expect(mockState.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('codex provider service tier observer skipped oversized response'),
    );

    mockState.logger.warn.mockClear();
    mockState.logger.info.mockClear();
    const jsonSink = observer({
      reqId: 54, method: 'POST', url: '/v1/responses', upstreamBase: 'https://example.test',
      status: 200, requestHeaders: { 'thread-id': 'thread-large-json' },
      responseHeaders: { 'content-type': 'application/json' },
      requestBody: Buffer.from('{}'),
    });
    jsonSink?.onData?.(Buffer.alloc(2 * 1024 * 1024, 0x20));
    jsonSink?.onData?.(Buffer.from('{"service_tier":"priority"}'));
    jsonSink?.onEnd?.();
    expect(mockState.logger.warn).toHaveBeenCalledWith(expect.stringContaining('skipped oversized response'));
    expect(mockState.logger.info).not.toHaveBeenCalledWith(expect.stringContaining('service tier observed'));
  });

  it('clears registered prompts and disposes proxy handle on dispose', async () => {
    const dispose = vi.fn(async () => undefined);
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose,
    });
    await host.ensureCodexProxyReady();

    host.registerComposed('session-1', 'thread-1', 'PRODUCT_PROMPT');

    await host.disposeCodexProxy();

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mockState.capturedRegistry?.get('thread-1')).toBeUndefined();
  });

  it('reports handle readiness for the spawn active decision', async () => {
    const host = await freshCodexProxyHost();
    expect(host.isCodexProxyHandleReady()).toBe(false);

    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    expect(host.isCodexProxyHandleReady()).toBe(true);
  });

  it('keeps failed warmup not-ready and permits the next explicit startup attempt', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockRejectedValueOnce(new Error('port in use'));

    await host.ensureCodexProxyReady();

    expect(host.isCodexProxyHandleReady()).toBe(false);
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    expect(host.isCodexProxyHandleReady()).toBe(true);
    expect(host.getCodexProxyEndpoint()).toBe('http://127.0.0.1:43210');
  });

  it('deduplicates concurrent proxy startup calls', async () => {
    const host = await freshCodexProxyHost();
    let resolveStart!: (value: { url: string; dispose: () => Promise<void> }) => void;
    mockState.createAnthropicCompatProxy.mockReturnValueOnce(new Promise((resolve) => {
      resolveStart = resolve;
    }));

    const first = host.ensureCodexProxyReady();
    const second = host.ensureCodexProxyReady();
    expect(mockState.createAnthropicCompatProxy).toHaveBeenCalledTimes(1);

    resolveStart({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await Promise.all([first, second]);

    expect(host.getCodexProxyEndpoint()).toBe('http://127.0.0.1:43210');
  });
});

describe('createModelRoutingTransform —— Anthropic 桥的额度回调安装门', () => {
  it('does not install it for a custom anthropic-compatible provider on an API key', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setCustomProviders([
      buildUserProvider({
        id: 'anthropic-compatible',
        name: 'Anthropic Compatible',
        runtimes: {
          codex: {
            baseUrl: 'https://messages.provider.example/v1',
            wireProtocol: 'anthropic-messages',
            models: [{ id: 'claude-compatible', name: 'Claude Compatible' }],
          },
        },
      }),
    ]);
    setCustomProviderKeyReader(() => 'provider-key');
    host.registerComposed('session-quota-gate-custom', 'thread-quota-gate-custom', 'PRODUCT_PROMPT');
    setSessionProvider('session-quota-gate-custom', 'anthropic-compatible');
    host.setCodexProxyAuthInjection('env-key');

    try {
      await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'claude-compatible' },
        {
          reqId: 1,
          method: 'POST',
          url: '/responses',
          headers: { 'thread-id': 'thread-quota-gate-custom' },
        },
      ));

      const config = (mockState.createResponsesAnthropicHandler.mock.calls as unknown as Array<[
        { upstreamBase: string; onUpstreamResponse?: unknown },
      ]>).at(-1)?.[0];
      expect(config?.upstreamBase).toBe('https://messages.provider.example/v1');
      expect(config?.onUpstreamResponse).toBeUndefined();
    } finally {
      host.unregister('session-quota-gate-custom');
      clearSessionProvider('session-quota-gate-custom');
      setCustomProviders([]);
      setCustomProviderKeyReader(() => null);
    }
  });
});

describe('createModelRoutingTransform —— custom Provider native imagegen prefix', () => {
  it('routes generate/edit to the selected custom Provider and strips internal actor auth', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'image-provider',
      name: 'Image Provider',
      runtimes: {
        codex: {
          baseUrl: 'https://images.example/v1',
          requestPath: '/v1/responses',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [
            { id: 'chat-image', name: 'Chat Image' },
            { id: 'chat-text', name: 'Chat Text', supportsImageInput: true },
          ],
        },
      },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'provider-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);

    try {
      const imageDecision = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'gpt-image-2', prompt: 'draw' },
          {
            reqId: 1,
            method: 'POST',
            url: `/_cindy/custom-provider/${route.routeId}/images/generations`,
            headers: {
              authorization: 'Bearer chatgpt-oauth',
              'chatgpt-account-id': 'account',
              'x-openai-actor-authorization': 'local-image-extension',
            },
          },
        ),
      );
      expect(imageDecision).toEqual(
        expect.objectContaining({
          upstreamOverride: 'https://images.example/v1',
          pathOverride: '/images/generations',
          headerOverride: expect.objectContaining({ authorization: 'Bearer provider-key' }),
          headerDelete: expect.arrayContaining([
            'chatgpt-account-id',
            'x-openai-actor-authorization',
          ]),
        }),
      );

      const responseDecision = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'chat-image', input: [] },
          {
            reqId: 2,
            method: 'POST',
            url: `/_cindy/custom-provider/${route.routeId}/responses`,
            headers: { authorization: 'Bearer placeholder' },
          },
        ),
      );
      expect(responseDecision).toEqual(
        expect.objectContaining({
          upstreamOverride: 'https://images.example/v1',
          pathOverride: '/responses',
        }),
      );

      const secondModelDecision = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'chat-text', input: [] },
          {
            reqId: 3,
            method: 'POST',
            url: `/_cindy/custom-provider/${route.routeId}/responses`,
            headers: {},
          },
        ),
      );
      expect(secondModelDecision).toEqual(
        expect.objectContaining({
          upstreamOverride: 'https://images.example/v1',
          pathOverride: '/responses',
        }),
      );
    } finally {
      setCustomProviderKeyReader(() => null);
      host.setCodexAppliedCustomProviderRoutes([]);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('keeps auth-none, generic OAuth, and Provider-owned actor headers isolated on the prefix', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const {
      setCustomProviderHeaderReader,
      setCustomProviderKeyReader,
      setOAuthTokenReader,
    } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const providers = [
      buildUserProvider({
        id: 'none-images',
        name: 'None Images',
        auth: { method: 'none' },
        runtimes: {
          codex: {
            baseUrl: 'http://127.0.0.1:44551/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [{ id: 'none-image', name: 'None Image' }],
          },
        },
      }),
      buildUserProvider({
        id: 'oauth-images',
        name: 'OAuth Images',
        auth: {
          method: 'oauth',
          oauth: {
            authorizeUrl: 'https://oauth-images.example/authorize',
            tokenUrl: 'https://oauth-images.example/token',
            clientId: 'public-client',
            scopes: 'images',
          },
        },
        runtimes: {
          codex: {
            baseUrl: 'https://oauth-images.example/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [{ id: 'oauth-image', name: 'OAuth Image' }],
          },
        },
      }),
      buildUserProvider({
        id: 'actor-images',
        name: 'Actor Images',
        runtimes: {
          codex: {
            baseUrl: 'https://actor-images.example/v1',
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            headers: { 'X-OpenAI-Actor-Authorization': 'provider-owned-actor' },
            models: [{ id: 'actor-image', name: 'Actor Image' }],
          },
        },
      }),
    ];
    const catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, ...providers],
    };
    const routes = deriveCodexCustomProviderRoutes(catalog);
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-api-key');
    setCustomProviderHeaderReader((providerId) =>
      providerId === 'actor-images'
        ? { 'X-OpenAI-Actor-Authorization': 'provider-owned-actor' }
        : null,
    );
    setOAuthTokenReader(() => 'fake-oauth-token');
    host.setCodexAppliedCustomProviderRoutes(routes);

    try {
      const decisionFor = (providerId: string) => {
        const route = routes.find((candidate) => candidate.providerId === providerId)!;
        return Promise.resolve(host.createModelRoutingTransform()(
          { model: 'gpt-image-2' },
          {
            reqId: 1,
            method: 'POST',
            url: `/_cindy/custom-provider/${route.routeId}/images/generations`,
            headers: {
              authorization: 'Bearer loopback-placeholder',
              'x-openai-actor-authorization': 'local-image-extension',
            },
          },
        ));
      };
      const none = await decisionFor('none-images');
      expect(none).toEqual(expect.objectContaining({
        upstreamOverride: 'http://127.0.0.1:44551/v1',
        headerDelete: expect.arrayContaining([
          'authorization',
          'x-openai-actor-authorization',
        ]),
      }));
      expect(none?.headerOverride?.authorization).toBeUndefined();

      none?.forwardLifecycle?.onStart?.();
      none?.forwardLifecycle?.onFailure?.('retry-rejected');
      const noneLifecycleLogs = [
        ...mockState.logger.info.mock.calls,
        ...mockState.logger.warn.mock.calls,
      ]
        .map((call) => String(call[0] ?? ''))
        .filter((line) => line.includes('codex_image_generation_forward_'));
      expect(noneLifecycleLogs).toHaveLength(2);
      expect(JSON.stringify(noneLifecycleLogs)).not.toContain('authSource');
      expect(noneLifecycleLogs[1]).toContain('outcome       : local_retry_rejected');

      const oauth = await decisionFor('oauth-images');
      expect(oauth).toEqual(expect.objectContaining({
        upstreamOverride: 'https://oauth-images.example/v1',
        headerOverride: expect.objectContaining({ authorization: 'Bearer fake-oauth-token' }),
        headerDelete: expect.arrayContaining(['x-openai-actor-authorization']),
      }));

      const actor = await decisionFor('actor-images');
      expect(actor).toEqual(expect.objectContaining({
        headerOverride: expect.objectContaining({
          authorization: 'Bearer fake-api-key',
          'x-openai-actor-authorization': 'provider-owned-actor',
        }),
      }));
      expect(actor?.headerDelete ?? []).not.toContain('x-openai-actor-authorization');
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderHeaderReader(() => null);
      setCustomProviderKeyReader(() => null);
      setOAuthTokenReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('rejects malformed, deleted and stale prefixed routes without falling back', async () => {
    const host = await freshCodexProxyHost();
    const invalid = await Promise.resolve(
      host.createModelRoutingTransform()(
        { model: 'gpt-image-2' },
        {
          reqId: 1,
          method: 'POST',
          url: '/_cindy/custom-provider/not-a-route/images/edits',
          headers: {},
        },
      ),
    );
    expect(invalid).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));

    const deleted = await Promise.resolve(
      host.createModelRoutingTransform()(
        { model: 'gpt-image-2' },
        {
          reqId: 2,
          method: 'POST',
          url: '/_cindy/custom-provider/0123456789abcdefabcd/images/edits',
          headers: {},
        },
      ),
    );
    expect(deleted).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));
  });

  it('gates image endpoints by the frozen capability while keeping generic Responses routing', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'future-capability-provider',
      name: 'Future Capability Provider',
      runtimes: {
        codex: {
          baseUrl: 'https://future-capability.example/v1',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'future-chat', name: 'Future Chat' }],
        },
      },
    });
    const catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, provider],
    };
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    const futureOnlyRoute = {
      ...route,
      capabilities: { imageGeneration: false, futureCapabilityFixture: true },
    };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'future-provider-key');
    host.setCodexAppliedCustomProviderRoutes([futureOnlyRoute]);

    try {
      const imageDecision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-image-2' },
        {
          reqId: 1,
          method: 'POST',
          url: `/_cindy/custom-provider/${route.routeId}/images/generations`,
          headers: {},
        },
      ));
      expect(imageDecision).toEqual(
        expect.objectContaining({ localHandler: expect.any(Function) }),
      );

      const responseDecision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'future-chat', input: [] },
        {
          reqId: 2,
          method: 'POST',
          url: `/_cindy/custom-provider/${route.routeId}/responses`,
          headers: {},
        },
      ));
      expect(responseDecision).toEqual(expect.objectContaining({
        upstreamOverride: 'https://future-capability.example/v1',
        pathOverride: '/responses',
      }));
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('keeps the running Host snapshot during capability/model changes and fails closed after deletion', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const beforeProvider = buildUserProvider({
      id: 'busy-image-provider',
      name: 'Busy Image Provider',
      runtimes: {
        codex: {
          baseUrl: 'https://busy-images.example/v1',
          requestPath: '/v1/responses',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'old-image-chat', name: 'Old Image Chat' }],
        },
      },
    });
    const beforeCatalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, beforeProvider],
    };
    const route = deriveCodexCustomProviderRoutes(beforeCatalog)[0]!;
    setActiveCatalog(beforeCatalog);
    setCustomProviderKeyReader(() => 'provider-key');
    host.setCodexAppliedCustomProviderRoutes([route]);

    try {
      const changedProvider = buildUserProvider({
        id: 'busy-image-provider',
        name: 'Busy Image Provider',
        runtimes: {
          codex: {
            baseUrl: 'https://busy-images.example/v1',
            requestPath: '/v1/responses',
            wireProtocol: 'openai-responses',
            models: [{ id: 'new-text-chat', name: 'New Text Chat' }],
          },
        },
      });
      setActiveCatalog({
        ...BUNDLED_CATALOG,
        providers: [...BUNDLED_CATALOG.providers, changedProvider],
      });

      const oldTurnDecision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'old-image-chat', input: [] },
        {
          reqId: 1,
          method: 'POST',
          url: `/_cindy/custom-provider/${route.routeId}/responses`,
          headers: {},
        },
      ));
      expect(oldTurnDecision).toEqual(expect.objectContaining({
        upstreamOverride: 'https://busy-images.example/v1',
        pathOverride: '/responses',
      }));

      setActiveCatalog(BUNDLED_CATALOG);
      const deletedDecision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-image-2' },
        {
          reqId: 2,
          method: 'POST',
          url: `/_cindy/custom-provider/${route.routeId}/images/edits`,
          headers: {},
        },
      ));
      expect(deletedDecision).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));

      host.setCodexAppliedCustomProviderRoutes([]);
      const afterRestartDecision = await Promise.resolve(host.createModelRoutingTransform()(
        { model: 'gpt-image-2' },
        {
          reqId: 3,
          method: 'POST',
          url: `/_cindy/custom-provider/${route.routeId}/images/generations`,
          headers: {},
        },
      ));
      expect(afterRestartDecision).toEqual(
        expect.objectContaining({ localHandler: expect.any(Function) }),
      );
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('never combines an old Host image route with a newer credential generation', async () => {
    const host = await freshCodexProxyHost();
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { beginProviderRouteMutation, setCustomProviderKeyReader } =
      await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const providerFor = (baseUrl: string) =>
      buildUserProvider({
        id: 'busy-credential-image-provider',
        name: 'Busy Credential Image Provider',
        runtimes: {
          codex: {
            baseUrl,
            wireProtocol: 'openai-responses',
            supportsImageGeneration: true,
            models: [{ id: 'image-chat', name: 'Image Chat' }],
          },
        },
      });
    const oldProvider = providerFor('https://old-credential-images.example/v1');
    const oldCatalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, oldProvider],
    };
    setActiveCatalog(oldCatalog);
    setCustomProviderKeyReader(() => 'old-provider-key');
    const oldRoute = deriveCodexCustomProviderRoutes(oldCatalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([oldRoute]);
    let finishMutation: ReturnType<typeof beginProviderRouteMutation> | null = null;

    try {
      finishMutation = beginProviderRouteMutation(oldProvider.id);
      const newProvider = providerFor('https://new-credential-images.example/v1');
      const newCatalog = {
        ...BUNDLED_CATALOG,
        providers: [...BUNDLED_CATALOG.providers, newProvider],
      };
      setActiveCatalog(newCatalog);
      setCustomProviderKeyReader(() => 'new-provider-key');

      const duringMutation = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'gpt-image-2' },
          {
            reqId: 1,
            method: 'POST',
            url: `/_cindy/custom-provider/${oldRoute.routeId}/images/generations`,
            headers: {},
          },
        ),
      );
      expect(duringMutation).toEqual(
        expect.objectContaining({ localHandler: expect.any(Function) }),
      );

      finishMutation.commit();
      finishMutation();
      const staleHost = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'gpt-image-2' },
          {
            reqId: 2,
            method: 'POST',
            url: `/_cindy/custom-provider/${oldRoute.routeId}/images/generations`,
            headers: {},
          },
        ),
      );
      expect(staleHost).toEqual(expect.objectContaining({ localHandler: expect.any(Function) }));

      const newRoute = deriveCodexCustomProviderRoutes(newCatalog)[0]!;
      host.setCodexAppliedCustomProviderRoutes([newRoute]);
      const restartedHost = await Promise.resolve(
        host.createModelRoutingTransform()(
          { model: 'gpt-image-2' },
          {
            reqId: 3,
            method: 'POST',
            url: `/_cindy/custom-provider/${newRoute.routeId}/images/generations`,
            headers: {},
          },
        ),
      );
      expect(restartedHost).toEqual(
        expect.objectContaining({
          upstreamOverride: 'https://new-credential-images.example/v1',
          headerOverride: expect.objectContaining({ authorization: 'Bearer new-provider-key' }),
        }),
      );
      expect(JSON.stringify(newRoute)).not.toContain('new-provider-key');
    } finally {
      finishMutation?.();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('routes a real multipart edit through the prefix with byte-identical body and Provider auth', async () => {
    const sensitiveResponseBody = '{"result":"private-upstream-response"}';
    const received: Array<{
      path: string;
      headers: Record<string, string | string[] | undefined>;
      body: Buffer;
    }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200, { 'content-type': 'application/json' }).end(sensitiveResponseBody);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    let upstreamClosed = false;
    const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const upstreamUrl = `http://private-user:private-password@127.0.0.1:${(upstream.address() as AddressInfo).port}/v1?private-query=value#private-fragment`;
    const expectedLoggedUpstream = `${upstreamOrigin}/v1`;
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementationOnce(
      actualProxy.createAnthropicCompatProxy,
    );
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderHeaderReader, setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'private-stored-provider-id',
      name: 'Private Provider Display Name',
      runtimes: {
        codex: {
          baseUrl: upstreamUrl,
          requestPath: '/v1/responses',
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'image-chat', name: 'Image Chat' }],
        },
      },
    });
    const catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, provider],
    };
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-provider-authorization-secret');
    setCustomProviderHeaderReader(() => ({
      'x-private-vendor-header': 'private-vendor-header-value',
    }));
    host.setCodexAppliedCustomProviderRoutes([route]);
    const boundary = 'cindy-native-edit';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nedit\r\n`),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="private-image-name.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      Buffer.from([0, 255, 128, 13, 10, 77]),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const requestRawTarget = (
      proxyEndpoint: string,
      target: string,
      method: string,
      contentType?: string,
      rawBody?: Buffer | string,
    ) =>
      new Promise<number>((resolve, reject) => {
        const proxy = new URL(proxyEndpoint);
        const requestBody = rawBody === undefined
          ? undefined
          : Buffer.isBuffer(rawBody)
            ? rawBody
            : Buffer.from(rawBody);
        const req = httpRequest(
          {
            hostname: proxy.hostname,
            port: proxy.port,
            method,
            path: target,
            headers: {
              ...(contentType ? { 'content-type': contentType } : {}),
              ...(requestBody ? { 'content-length': String(requestBody.length) } : {}),
              authorization: 'Bearer loopback-placeholder',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        if (requestBody) req.write(requestBody);
        req.end();
      });

    try {
      await host.ensureCodexProxyReady();
      const proxyEndpoint = host.getCodexProxyEndpoint();
      mockState.logger.info.mockClear();
      mockState.logger.warn.mockClear();
      mockState.logger.debug.mockClear();
      const invalidRequests = [
        {
          path: '/_cindy/custom-provider/not-a-route/images/edits',
          method: 'POST',
          contentType: `multipart/form-data; boundary=${boundary}`,
          requestBody: body,
        },
        {
          path: `/_cindy/custom-provider/${route.routeId}/images/edits/extra`,
          method: 'POST',
          contentType: 'application/json',
          requestBody: '{}',
        },
        {
          path: `/_cindy/custom-provider%2F${route.routeId}%2Fimages%2Fedits`,
          method: 'POST',
          contentType: 'application/octet-stream',
          requestBody: body,
        },
        {
          path: `/_cindy/custom-provider/${route.routeId}/images/edits`,
          method: 'PUT',
          contentType: `multipart/form-data; boundary=${boundary}`,
          requestBody: body,
        },
        {
          path: `/_cindy/custom-provider/${route.routeId}/files`,
          method: 'POST',
          contentType: 'application/json',
          requestBody: '{}',
        },
        { path: '/_cindy/custom-provider', method: 'POST' },
        { path: '/_cindy/custom-provider/', method: 'POST' },
        { path: `/_cindy/imagegen/${route.routeId}/images/edits`, method: 'POST' },
        { path: '//_cindy//custom-provider//', method: 'GET' },
        { path: '/_cindy/custom-provider/../responses', method: 'POST', contentType: 'application/json', requestBody: '{}' },
        { path: '/_cindy/custom-provider/./responses', method: 'POST' },
        { path: '/_cindy/custom-provider/%2e%2e/responses', method: 'POST', contentType: 'text/plain', requestBody: 'opaque' },
        { path: '/_CINDY/Custom-Provider/anything', method: 'POST' },
        { path: '/_cindy/custom-provid%65r/anything', method: 'POST' },
        { path: `/_cindy/custom-provider%2f${route.routeId}%2fimages%2fedits`, method: 'POST' },
        { path: `/_cindy/custom-provider%5c${route.routeId}%5cimages%5cedits`, method: 'POST' },
        { path: `/_cindy\\custom-provider\\${route.routeId}\\images\\edits`, method: 'POST' },
        { path: `/_cindy/custom-provider/${route.routeId}/images/edits#fragment`, method: 'POST' },
        { path: `/other/../_cindy/custom-provider/${route.routeId}/images/edits`, method: 'POST' },
        {
          path: `${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/edits/extra`,
          method: 'POST',
          contentType: `multipart/form-data; boundary=${boundary}`,
          requestBody: body,
        },
        {
          path: `${proxyEndpoint}\\_cindy\\custom-provider\\${route.routeId}\\images\\edits`,
          method: 'POST',
          contentType: 'application/octet-stream',
          requestBody: body,
        },
      ];
      for (const invalidRequest of invalidRequests) {
        const status = await requestRawTarget(
          proxyEndpoint,
          invalidRequest.path,
          invalidRequest.method,
          invalidRequest.contentType,
          invalidRequest.requestBody,
        );
        expect(status, invalidRequest.path).toBeGreaterThanOrEqual(400);
      }
      expect(received).toHaveLength(0);
      const imageGenerationLogLines = (): string[] =>
        [...mockState.logger.info.mock.calls, ...mockState.logger.warn.mock.calls]
          .map((call) => String(call[0] ?? ''))
          .filter((line) => line.includes('codex_image_generation_forward_'));
      expect(imageGenerationLogLines()).toEqual([]);

      const response = await fetch(
        `${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/edits`,
        {
          method: 'POST',
          headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
            authorization: 'Bearer loopback-placeholder',
            'x-openai-actor-authorization': 'local-image-extension',
          },
          body,
        },
      );
      expect(response.status).toBe(200);
      const generationBody = JSON.stringify({
        model: 'gpt-image-2',
        prompt: 'private-generation-prompt',
        size: '1536x1024',
        quality: 'high',
        background: 'transparent',
        n: 2,
        output_format: 'png',
        output_compression: 85,
        moderation: 'auto',
        partial_images: 1,
        stream: false,
        response_format: 'b64_json',
        unknown_private_field: 'private-unknown-value',
        input: { image_url: 'data:image/png;base64,private-base64-payload' },
      });
      const generationResponse = await fetch(
        `${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/generations`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer loopback-placeholder',
            'x-openai-actor-authorization': 'local-image-extension',
          },
          body: generationBody,
        },
      );
      expect(generationResponse.status).toBe(200);
      const customModelBody = JSON.stringify({
        model: 'vendor-image-model-v2',
        prompt: 'second-private-prompt',
      });
      expect(
        (
          await fetch(`${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/generations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: customModelBody,
          })
        ).status,
      ).toBe(200);
      const overlongModel = `private-overlong-prefix-${'x'.repeat(140)}-private-overlong-tail`;
      expect(
        (
          await fetch(`${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/generations`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: overlongModel, prompt: 'third-private-prompt' }),
          })
        ).status,
      ).toBe(200);
      expect(received).toHaveLength(4);
      expect(received[0]?.path).toBe('/v1/images/edits?private-query=value');
      expect(received[0]?.body).toEqual(body);
      expect(received[0]?.headers['content-type']).toBe(
        `multipart/form-data; boundary=${boundary}`,
      );
      expect(received[0]?.headers['content-length']).toBe(String(body.length));
      expect(received[0]?.headers.authorization).toBe('Bearer fake-provider-authorization-secret');
      expect(received[0]?.headers['x-private-vendor-header']).toBe('private-vendor-header-value');
      expect(received[0]?.headers['x-openai-actor-authorization']).toBeUndefined();
      expect(received[1]?.path).toBe('/v1/images/generations?private-query=value');
      expect(received[1]?.body.toString('utf8')).toBe(generationBody);
      expect(received[1]?.headers.authorization).toBe('Bearer fake-provider-authorization-secret');

      const successfulLogs = imageGenerationLogLines();
      expect(successfulLogs).toHaveLength(8);
      for (const [operation, expectedCount] of [
        ['edit', 2],
        ['generation', 6],
      ] as const) {
        const operationLogs = successfulLogs.filter((line) =>
          line.includes(`operation     : ${operation}`),
        );
        expect(operationLogs).toHaveLength(expectedCount);
        expect(operationLogs[0]).toContain('codex_image_generation_forward_start');
        expect(operationLogs[1]).toContain('codex_image_generation_forward_complete');
        const correlationIds = operationLogs.map(
          (line) => /correlationId\s+:\s+([0-9a-f-]{36})/.exec(line)?.[1],
        );
        expect(correlationIds[0]).toBeTruthy();
        expect(correlationIds[1]).toBe(correlationIds[0]);
        expect(operationLogs[1]).toContain('status        : 200');
        expect(operationLogs[1]).toContain('outcome       : success');
        expect(operationLogs[1]).toMatch(/durationMs\s+:\s+\d+/);
      }
      for (const line of successfulLogs) {
        expect(line).toContain(`routeId       : ${route.routeId}`);
        expect(line).toContain('target        : custom-provider');
        expect(line).not.toContain('authSource');
        expect(line).not.toContain('upstreamUrl');
        expect(line).not.toContain('imageParams');
      }

      const detailLogs = mockState.logger.debug.mock.calls
        .map((call) => String(call[0] ?? ''))
        .filter((line) => line.includes('codex_image_generation_forward_details'));
      expect(detailLogs).toHaveLength(4);
      const editDetails = detailLogs.filter((line) => /operation\s+:\s+edit/.test(line));
      expect(editDetails).toHaveLength(1);
      expect(editDetails[0]).toContain('upstreamUrl');
      expect(editDetails[0]).toContain(`${expectedLoggedUpstream}/images/edits`);
      expect(editDetails[0]).not.toContain('imageParams');
      const generationDetails = detailLogs.filter((line) =>
        /operation\s+:\s+generation/.test(line),
      );
      expect(generationDetails).toHaveLength(3);
      expect(generationDetails[0]).toContain('upstreamUrl');
      expect(generationDetails[0]).toContain(`${expectedLoggedUpstream}/images/generations`);
      for (const expected of [
        '"model": "gpt-image-2"',
        '"size": "1536x1024"',
        '"quality": "high"',
        '"background": "transparent"',
        '"n": 2',
        '"output_format": "png"',
        '"output_compression": 85',
        '"moderation": "auto"',
        '"partial_images": 1',
        '"stream": false',
        '"response_format": "b64_json"',
      ]) {
        expect(generationDetails[0]).toContain(expected);
      }
      expect(generationDetails[1]).toContain('"model": "vendor-image-model-v2"');
      expect(generationDetails[2]).toContain('"model": "[truncated]"');
      expect(JSON.stringify(detailLogs)).not.toContain('private-overlong-tail');

      const sensitiveValues = [
        'authSource',
        upstreamUrl,
        '127.0.0.1',
        'private-user',
        'private-password',
        'private-query',
        'private-fragment',
        'private-stored-provider-id',
        'Private Provider Display Name',
        'fake-provider-authorization-secret',
        'authorization',
        'x-private-vendor-header',
        'private-vendor-header-value',
        'private-generation-prompt',
        'private-base64-payload',
        'private-unknown-value',
        'second-private-prompt',
        'third-private-prompt',
        'private-image-name.bin',
        'private-upstream-response',
      ];
      const serializedSuccessfulLogs = JSON.stringify(successfulLogs);
      for (const sensitiveValue of sensitiveValues) {
        expect(serializedSuccessfulLogs).not.toContain(sensitiveValue);
      }
      const serializedDetails = JSON.stringify(detailLogs);
      for (const sensitiveValue of sensitiveValues.filter((value) =>
        [upstreamUrl, '127.0.0.1'].includes(value),
      )) {
        expect(serializedDetails).toContain(
          sensitiveValue === upstreamUrl ? expectedLoggedUpstream : sensitiveValue,
        );
      }
      for (const sensitiveValue of sensitiveValues.filter(
        (value) => ![upstreamUrl, '127.0.0.1'].includes(value),
      )) {
        expect(serializedDetails).not.toContain(sensitiveValue);
      }

      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      upstreamClosed = true;
      mockState.logLevel = 'info';
      const transportResponse = await fetch(
        `${proxyEndpoint}/_cindy/custom-provider/${route.routeId}/images/generations`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: generationBody,
        },
      );
      expect(transportResponse.status).toBe(502);
      const transportLogs = imageGenerationLogLines().slice(8);
      expect(transportLogs).toHaveLength(2);
      expect(transportLogs[0]).toContain('codex_image_generation_forward_start');
      expect(transportLogs[1]).toContain('codex_image_generation_forward_failure');
      expect(transportLogs[1]).toContain('outcome       : network_error');
      const transportCorrelationIds = transportLogs.map(
        (line) => /correlationId\s+:\s+([0-9a-f-]{36})/.exec(line)?.[1],
      );
      expect(transportCorrelationIds[0]).toBeTruthy();
      expect(transportCorrelationIds[1]).toBe(transportCorrelationIds[0]);
      const serializedTransportLogs = JSON.stringify(transportLogs);
      for (const sensitiveValue of [...sensitiveValues, 'ECONNREFUSED']) {
        expect(serializedTransportLogs).not.toContain(sensitiveValue);
      }
      expect(
        mockState.logger.debug.mock.calls.filter((call) =>
          String(call[0] ?? '').includes('codex_image_generation_forward_details'),
        ),
      ).toHaveLength(4);
      expect(mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]).not.toHaveProperty(
        'forwardLifecycleObserver',
      );
    } finally {
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderHeaderReader(() => null);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      if (!upstreamClosed) {
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    }
  });

  it('rewrites BYOK image aliases per Provider over HTTP, including multipart and frozen hosts', async () => {
    const received: Array<{ path: string; body: Buffer; headers: Record<string, string | string[] | undefined> }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', body: Buffer.concat(chunks), headers: req.headers });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementation(actualProxy.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
    const { buildByokProvider } = await import('../../model-access/byokProvider.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const providers = ['byok-a', 'byok-b'].map((id) => buildByokProvider({
      provider: {
        id, name: id, connectionRevision: 1,
        models: [{ id: `${id}/chat`, mode: 'chat', agents: ['codex'], currency: 'CNY',
          perAgent: { codex: { wireProtocol: 'openai-responses' } } },
          { id: `${id}/gpt-image-2`, mode: 'image_generation', currency: 'CNY', perAgent: {} }],
        imageBinding: { enabled: true, modelId: 'gpt-image-2', wireModel: 'gpt-image-2',
          litellmModel: `${id}/gpt-image-2`, supportsEdit: true },
      },
      credential: { providerId: id, status: 'ready', connectionRevision: 1,
        endpoint: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
        apiKey: `fake-${id}` },
    }));
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, ...providers] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader((id) => providers.some((p) => p.id === id) ? `fake-${id}` : null);
    const routes = deriveCodexCustomProviderRoutes(catalog);
    host.setCodexAppliedCustomProviderRoutes(routes);
    expect(routes.every((route) => route.routing.imageModel)).toBe(true);
    const payload = { model: 'gpt-image-2', prompt: 'draw', quality: 'auto', vendor_field: 'retain',
      input: [{ type: 'custom_tool_call', id: 'fc_original', call_id: 'call_original' }] };
    try {
      await host.ensureCodexProxyReady();
      await host.ensureCodexCustomContextProxyReady('byok-image-test', 'env-key', routes);
      host.setCodexAppliedCustomProviderRoutes(routes.map((route) => ({ ...route,
        routing: { ...route.routing, imageModel: { ...route.routing.imageModel!, litellmModel: 'wrong-global-alias' } },
      })));
      for (const route of routes) {
        const endpoint = host.getCodexCustomContextProxyEndpoint('byok-image-test');
        for (const operation of ['generations', 'edits']) {
          const response = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/images/${operation}`, {
            method: 'POST', headers: { 'content-type': 'application/json',
              originator: 'codex_cli_rs', 'chatgpt-account-id': 'fake-account' }, body: JSON.stringify(payload),
          });
          expect(response.status).toBe(200);
          await response.text();
          const request = received.at(-1)!;
          expect(request.path).toBe(`/v1/images/${operation}`);
          expect(request.headers.authorization).toBe(`Bearer fake-${route.providerId}`);
          expect(request.headers.originator).toBe('cindy');
          expect(request.headers).not.toHaveProperty('chatgpt-account-id');
          expect(JSON.parse(request.body.toString())).toEqual({ ...payload, model: `${route.providerId}/gpt-image-2` });
          expect(request.headers['content-length']).toBe(String(request.body.length));
        }
        const pixels = new Uint8Array([0, 255, 128, 13, 10, 77]);
        const form = new FormData();
        form.set('model', 'gpt-image-2');
        form.set('prompt', 'edit');
        form.append('image[]', new Blob([pixels], { type: 'image/png' }), 'input.png');
        form.append('image[]', new Blob([pixels], { type: 'image/png' }), 'input-2.png');
        form.set('mask', new Blob([pixels], { type: 'image/png' }), 'mask.png');
        const response = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/images/edits`, {
          method: 'POST', body: form,
        });
        expect(response.status).toBe(200);
        await response.text();
        const request = received.at(-1)!;
        const uploaded = await new Response(new Uint8Array(request.body), {
          headers: { 'content-type': String(request.headers['content-type']) },
        }).formData();
        expect(uploaded.get('model')).toBe(`${route.providerId}/gpt-image-2`);
        expect(uploaded.get('prompt')).toBe('edit');
        expect(uploaded.getAll('image[]')).toHaveLength(2);
        const file = uploaded.getAll('image[]')[0] as File;
        expect(file.name).toBe('input.png');
        expect(file.type).toBe('image/png');
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(pixels);
        expect(new Uint8Array(await (uploaded.get('mask') as File).arrayBuffer())).toEqual(pixels);
        expect(request.headers.authorization).toBe(`Bearer fake-${route.providerId}`);
        expect(request.headers['content-length']).toBe(String(request.body.length));
      }
      host.setCodexAppliedCustomProviderRoutes(routes);
      const response = await fetch(`${host.getCodexProxyEndpoint()}/_cindy/custom-provider/${routes[0]!.routeId}/images/generations`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(JSON.parse(received.at(-1)!.body.toString()).model).toBe('byok-a/gpt-image-2');
      const count = received.length;
      const rejected = await fetch(`${host.getCodexProxyEndpoint()}/_cindy/custom-provider/${routes[0]!.routeId}/images/generations`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, model: 'byok-b/gpt-image-2' }),
      });
      expect(rejected.status).toBe(502);
      await rejected.text();
      expect(received).toHaveLength(count);

      const { bindHostedSessionProvider } = await import('../session-provider-store.js');
      const { registerGuestProviderRoute } = await import('../guest-provider-route-store.js');
      let allowedImage: string | undefined;
      for (const scope of ['owner', 'guest']) {
        const allowsModel = (model: string) => model === 'byok-a/chat' || model === allowedImage;
        const sessionId = `remote-image-${scope}`;
        const binding = scope === 'owner'
          ? bindHostedSessionProvider(sessionId, 'byok-a', (providerId, model) => providerId === 'byok-a' && allowsModel(model))
          : registerGuestProviderRoute(sessionId, 'byok-a', allowsModel, () => true);
        host.registerComposed(sessionId, 'remote-image-thread', 'prompt');
        try {
          for (const bound of [true, false]) {
            const imageRoute = { ...routes[0]!, routing: { ...routes[0]!.routing } };
            if (!bound) delete imageRoute.routing.imageModel;
            const contextId = `remote-image-${scope}-${bound}`;
            await host.ensureCodexCustomContextProxyReady(contextId, 'env-key', [imageRoute],
              scope === 'guest' ? 'byok-a' : undefined, scope === 'guest' ? sessionId : undefined);
            const endpoint = host.getCodexCustomContextProxyEndpoint(contextId);
            const post = (multipart: boolean) => {
              const form = new FormData();
              form.set('model', 'gpt-image-2');
              form.set('image', new Blob([new Uint8Array([0, 255, 128])], { type: 'image/png' }), 'input.png');
              return fetch(`${endpoint}/_cindy/custom-provider/${imageRoute.routeId}/images/${multipart ? 'edits' : 'generations'}`, {
                method: 'POST', headers: { ...(scope === 'owner' ? { 'thread-id': 'remote-image-thread' } : {}),
                  ...(!multipart ? { 'content-type': 'application/json' } : {}) },
                body: multipart ? form : JSON.stringify(payload),
              });
            };
            allowedImage = undefined;
            for (const multipart of [false, true]) {
              const before = received.length;
              const denied = await post(multipart);
              expect(denied.status).toBe(multipart ? 502 : 403);
              await denied.text();
              expect(received).toHaveLength(before);
            }
            allowedImage = bound ? 'byok-a/gpt-image-2' : 'gpt-image-2';
            for (const multipart of [false, true]) {
              const allowed = await post(multipart);
              expect(allowed.status).toBe(200);
              await allowed.text();
              const upstreamRequest = received.at(-1)!;
              const parsed = multipart
                ? await new Response(new Uint8Array(upstreamRequest.body), { headers: { 'content-type': String(upstreamRequest.headers['content-type']) } }).formData()
                : JSON.parse(upstreamRequest.body.toString());
              expect(multipart ? parsed.get('model') : parsed.model).toBe(bound ? 'byok-a/gpt-image-2' : 'gpt-image-2');
              if (multipart) expect(new Uint8Array(await (parsed.get('image') as File).arrayBuffer())).toEqual(new Uint8Array([0, 255, 128]));
            }
            allowedImage = undefined;
            for (const multipart of [false, true]) {
              const before = received.length;
              const revoked = await post(multipart);
              expect(revoked.status).toBe(multipart ? 502 : 403);
              await revoked.text();
              expect(received).toHaveLength(before);
            }
          }
        } finally {
          binding.release();
          host.unregister(sessionId);
        }
      }
    } finally {
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('applies endpoint request normalization to custom Provider WebSocket frames', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'xai-ws-provider', name: 'xAI WebSocket',
      runtimes: { codex: {
        baseUrl: 'https://api.x.ai/v1',
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'grok-code', name: 'Grok Code' }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-xai-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
      };
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': 'xai-ws-thread' },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const payload = Buffer.from(JSON.stringify({
        type: 'response.create',
        model: 'grok-code',
        tools: [
          { type: 'web_search_preview', external_web_access: true, search_context_size: 'medium', search_content_types: ['image'] },
          { type: 'web_search', external_web_access: false },
        ],
        tool_choice: { type: 'web_search_preview' },
        input: 'hello',
      }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.tools).toEqual([
        { type: 'web_search', search_content_types: ['image'], enable_image_search: true },
      ]);
      expect(frame.tool_choice).toEqual({ type: 'web_search' });
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('applies profile-level normalization to custom Provider WebSocket frames', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'xai-ws-profile-provider', name: 'xAI WebSocket profile',
      runtimes: { codex: {
        baseUrl: 'https://api.x.ai/v1',
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'grok-build-0.1', name: 'Grok Build' }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-xai-profile-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
      };
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': 'xai-ws-profile-thread' },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const payload = Buffer.from(JSON.stringify({
        type: 'response.create', model: 'grok-build-0.1',
        reasoning: { effort: 'medium', summary: 'auto' },
        text: { verbosity: 'high' },
        input: 'hello',
      }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.reasoning).toBeUndefined();
      expect(frame.text).toBeUndefined();
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it.each([
    { label: 'MiniMax', slug: 'minimax-reasoning', baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-E2E', reasoning: { effort: 'xhigh', summary: 'auto' }, expected: { effort: 'high' } },
    { label: 'ByteDance Seed', slug: 'seed-reasoning', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2.0-pro', reasoning: { effort: 'high', summary: 'auto' }, expected: { effort: 'high' } },
  ])('normalizes $label provider reasoning options on custom Provider WebSocket frames', async ({ slug, baseUrl, model, reasoning, expected }) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const provider = buildUserProvider({
      id: `ws-${slug}-provider`, name: 'WebSocket reasoning provider',
      runtimes: { codex: {
        baseUrl,
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: model, name: model, reasoning: true, reasoningEfforts: ['high'] }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-reasoning-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    host.registerComposed(`${slug}-session`, `${slug}-thread`, 'PROMPT');
    setSessionProvider(`${slug}-session`, provider.id);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
      };
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': `${slug}-thread` },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const payload = Buffer.from(JSON.stringify({ type: 'response.create', model, reasoning, input: 'hello' }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.reasoning).toEqual(expected);
    } finally {
      clearSessionProvider(`${slug}-session`);
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('repairs strict gateway tool history on custom Provider WebSocket frames and namespaced HTTP fallback', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'ws-strict-history-provider', name: 'WebSocket strict history',
      runtimes: { codex: {
        baseUrl: 'https://gateway.invalid/v1',
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'moonshot/kimi-k3', name: 'Kimi K3' }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-strict-history-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
        transformRequest: RequestTransform[];
      };
      const call = { type: 'function_call', name: 'exec_command', call_id: 'call_strict_1', arguments: '{"cmd":"pwd"}' };
      const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] };
      const output = { type: 'function_call_output', call_id: 'call_strict_1', output: '/repo' };
      const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue' }] };
      const history = [call, assistant, output, user];
      const expected = [call, output, assistant, user];
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': 'strict-history-thread' },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const payload = Buffer.from(JSON.stringify({ type: 'response.create', model: 'moonshot/kimi-k3', input: history }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.input).toEqual(expected);

      const httpCtx = {
        method: 'POST', url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: {}, upstreamBase: 'https://gateway.invalid/v1', reqId: 7,
      };
      let forwardedHttp: unknown = { model: 'moonshot/kimi-k3', input: history };
      for (const transform of proxyOpts.transformRequest) {
        const next = transform(forwardedHttp, httpCtx);
        if (next !== null && next !== undefined) forwardedHttp = next;
      }
      expect((forwardedHttp as { input: unknown }).input).toEqual(expected);
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('preserves native tool declarations on ByteDance Seed provider WebSocket frames', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'ws-seed-tools-provider', name: 'WebSocket Seed tools provider',
      runtimes: { codex: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'doubao-seed-2.0-pro', name: 'doubao-seed-2.0-pro', reasoning: true, reasoningEfforts: ['high'] }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-seed-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
      };
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': 'seed-tools-thread' },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const execTool = { type: 'custom', name: 'exec', format: { type: 'text' } };
      const namespaceTool = {
        type: 'namespace', name: 'collaboration',
        tools: [{ type: 'function', name: 'followup_task', parameters: { type: 'object' } }],
      };
      const waitTool = { type: 'function', name: 'wait', parameters: { type: 'object' } };
      const payload = Buffer.from(JSON.stringify({
        type: 'response.create', model: 'doubao-seed-2.0-pro',
        reasoning: { effort: 'high', summary: 'auto' },
        tools: [execTool, namespaceTool, waitTool],
        tool_choice: { type: 'custom', name: 'exec' },
        input: [{ role: 'user', content: 'hello' }],
      }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.tools).toEqual([execTool, namespaceTool, waitTool]);
      expect(frame.tool_choice).toEqual({ type: 'custom', name: 'exec' });
      expect(frame.reasoning).toEqual({ effort: 'high' });
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  it('keeps custom Provider WebSocket frames free of stateless-provider continuation errors', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'opencode-ws-provider', name: 'OpenCode WebSocket',
      runtimes: { codex: {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'opencode/model', name: 'OpenCode model' }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-opencode-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexProxyReady();
      const proxyOpts = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0] as {
        prepareWebSocketRequest: (ctx: { url: string; headers: Record<string, string> }) => Promise<{
          transforms?: () => { outbound: Transform };
        }>;
      };
      const prepared = await proxyOpts.prepareWebSocketRequest({
        url: `/_cindy/custom-provider/${route.routeId}/responses`,
        headers: { 'thread-id': 'opencode-ws-thread' },
      });
      const transforms = prepared.transforms?.();
      if (!transforms) throw new Error('expected custom Provider WebSocket transforms');
      const { createWebSocketMessageTransform } = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
      const payload = Buffer.from(JSON.stringify({
        type: 'response.create',
        model: 'opencode/model',
        previous_response_id: 'resp_previous',
        input: [{ type: 'additional_tools', tools: [{ type: 'function', name: 'lookup' }] }],
      }));
      const header = Buffer.alloc(14);
      header[0] = 129; header[1] = 128 | 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
      const forwarded: Buffer[] = [];
      transforms.outbound.on('data', (chunk: Buffer) => forwarded.push(chunk));
      const ended = once(transforms.outbound, 'end');
      transforms.outbound.end(Buffer.concat([header, payload]));
      await ended;
      let message: Buffer = Buffer.alloc(0);
      const reader = createWebSocketMessageTransform(true, decoded => { message = decoded; return decoded; });
      reader.resume();
      const read = once(reader, 'end');
      reader.end(Buffer.concat(forwarded));
      await read;
      const frame = JSON.parse(message.toString('utf8'));
      expect(frame.previous_response_id).toBe('resp_previous');
      expect(frame.tools).toEqual([{ type: 'function', name: 'lookup' }]);
      expect(frame.input).toEqual([]);
    } finally {
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
    }
  });

  const sevenEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
  it.each([
    { efforts: [], requested: 'max', expected: undefined },
    { efforts: ['high'], requested: 'max', expected: 'high' },
    { efforts: ['high', 'max'], requested: 'max', expected: 'max' },
    { efforts: sevenEfforts, requested: 'ultra', expected: 'ultra' },
    { efforts: sevenEfforts, requested: 'persistent', expected: 'persistent' },
    { efforts: sevenEfforts, requested: 'xhigh', expected: 'xhigh' },
    { efforts: sevenEfforts, requested: 'disabled', expected: 'disabled' },
  ] as const)('reconciles frozen namespaced Responses capabilities $efforts for $requested over HTTP without rewriting native fields or image JSON', async ({ efforts, requested, expected }) => {
    const received: Array<{ path: string; body: string }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementationOnce(actualProxy.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'native-tool-id-provider', name: 'Native tools',
      runtimes: { codex: {
        baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
        wireProtocol: 'openai-responses', supportsImageGeneration: true,
        models: [{ id: 'codex/native-model', name: 'Native model', reasoning: true, reasoningEfforts: [...efforts] }],
      } },
    });
    provider.routing.codex!.supportsResponsesCustomTools = true;
    provider.routing.codex!.imageModel = {
      wireModel: 'gpt-image-2',
      litellmModel: 'local/should-not-rewrite',
      supportsEdit: true,
    };
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-native-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexCustomContextProxyReady('frozen-effort', 'env-key', [route]);
      const endpoint = host.getCodexCustomContextProxyEndpoint('frozen-effort');
      provider.models.codex![0]!.efforts = efforts.length ? [] : ['max'];
      setActiveCatalog(catalog);
      host.setCodexAppliedCustomProviderRoutes(deriveCodexCustomProviderRoutes(catalog));
      const body = {
        model: 'codex/native-model', max_tokens: 123, vendor_field: { retain: true },
        reasoning: { effort: requested, summary: 'auto' },
        tools: [{ type: 'custom', name: 'exec', format: { type: 'text' } }],
        input: [
          { type: 'custom_tool_call', id: 'fc_legacy', call_id: 'call_same', name: 'exec', input: '你好' },
          { type: 'custom_tool_call_output', id: 'fco_legacy', call_id: 'call_same', output: 'result' },
          { type: 'item_reference', id: 'fc_server_owned' },
          { type: 'compaction', encrypted_content: 'opaque' },
        ],
      };
      const repaired = { ...body, reasoning: { summary: 'auto', ...(expected ? { effort: expected } : {}) }, input: body.input.map((item, index) => index < 2
        ? { ...item, id: index === 0 ? 'ctc_legacy' : 'ctco_legacy' } : item) };
      const post = async (path: string, raw: string) => {
        const response = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
        });
        expect(response.status).toBe(200);
        await response.text();
      };
      await post('responses?native=true', JSON.stringify(body));
      expect(received[0]?.path).toBe('/v1/responses?native=true');
      expect(JSON.parse(received[0]!.body)).toEqual(repaired);
      const unchanged = JSON.stringify(repaired, null, 2);
      await post('responses', unchanged);
      expect(received[1]?.body).toBe(unchanged);
      const imageBody = JSON.stringify({ ...body, model: 'gpt-image-2', prompt: 'draw' }, null, 2);
      await post('images/generations', imageBody);
      expect(received[2]?.body).toBe(imageBody);
      expect(body.reasoning.effort).toBe(requested);
    } finally {
      await host.releaseCodexCustomContextProxy('frozen-effort');
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('repairs foreign compaction history on the namespaced HTTP fallback of WebSocket-enabled text routes', async () => {
    const received: Array<{ path: string; body: string }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementationOnce(actualProxy.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'ws-fallback-provider', name: 'WebSocket fallback',
      runtimes: { codex: {
        baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
        wireProtocol: 'openai-responses', supportsWebSockets: true,
        models: [{ id: 'ws-fallback/native-model', name: 'WS fallback model', reasoning: true, reasoningEfforts: ['high'] }],
      } },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'fake-ws-fallback-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexCustomContextProxyReady('ws-fallback', 'env-key', [route]);
      const endpoint = host.getCodexCustomContextProxyEndpoint('ws-fallback');
      const response = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'ws-fallback/native-model', stream: false,
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }] },
            { type: 'compaction', encrypted_content: 'opaque' },
          ],
        }),
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(received[0]?.path).toBe('/v1/responses');
      const forwarded = JSON.parse(received[0]!.body);
      expect(forwarded.input).toHaveLength(2);
      expect(forwarded.input[0]).toEqual({
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'earlier turn' }],
      });
      expect(forwarded.input[1]).toMatchObject({
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: expect.stringContaining('Earlier conversation history was compacted into an encrypted snapshot') }],
      });
    } finally {
      await host.releaseCodexCustomContextProxy('ws-fallback');
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('lowers and restores custom exec on default namespaced Responses routes while leaving image endpoints untouched', async () => {
    const received: Array<{ path: string; body: string }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        received.push({ path: req.url ?? '', body: raw });
        if ((req.url ?? '').includes('/responses')) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            id: 'resp_ns_exec',
            output: [{
              type: 'function_call',
              id: 'fc_exec_1',
              call_id: 'call_exec_1',
              name: 'exec',
              arguments: JSON.stringify({ input: 'text("ok")' }),
            }],
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementationOnce(actualProxy.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const provider = buildUserProvider({
      id: 'sensenova-imagegen',
      name: 'SenseNova Imagegen',
      runtimes: {
        codex: {
          baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          models: [{ id: 'sensenova-6.9-flash', name: 'SenseNova 6.9 Flash' }],
        },
      },
    });
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, provider] };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader(() => 'sensenova-key');
    const route = deriveCodexCustomProviderRoutes(catalog)[0]!;
    host.setCodexAppliedCustomProviderRoutes([route]);
    try {
      await host.ensureCodexCustomContextProxyReady('ns-exec-compat', 'env-key', [route]);
      const endpoint = host.getCodexCustomContextProxyEndpoint('ns-exec-compat');
      const historyOnly = { type: 'function', name: 'inspect', parameters: { type: 'object' } };
      const replay = { type: 'additional_tools', role: 'developer', id: 'old-tools' };
      const body = {
        model: 'sensenova-6.9-flash',
        vendor_field: { retain: true },
        tools: [
          { type: 'custom', name: 'exec', description: 'run code', format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } },
          { type: 'custom', name: 'apply_patch', description: 'edit files' },
          { type: 'function', name: 'wait', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'custom', name: 'exec' },
        input: [
          { ...replay, tools: [{ type: 'custom', name: 'exec', description: 'old schema' }, historyOnly] },
          { type: 'custom_tool_call', id: 'ctc_prev', call_id: 'call_prev', name: 'exec', input: 'text("prev")' },
          { type: 'custom_tool_call_output', id: 'ctco_prev', call_id: 'call_prev', output: 'prev' },
        ],
      };
      const res = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      const restored = await res.json() as { output: Array<Record<string, unknown>> };
      expect(restored.output[0]).toEqual({
        type: 'custom_tool_call',
        id: 'ctc_exec_1',
        call_id: 'call_exec_1',
        name: 'exec',
        input: 'text("ok")',
      });
      expect(JSON.parse(received[0]!.body)).toMatchObject({
        model: 'sensenova-6.9-flash',
        vendor_field: { retain: true },
        tools: [
          expect.objectContaining({
            type: 'function',
            name: 'exec',
            parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
          }),
          expect.objectContaining({
            type: 'function',
            name: 'apply_patch',
            parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
          }),
          { type: 'function', name: 'wait', parameters: { type: 'object' } },
        ],
        tool_choice: { type: 'function', name: 'exec' },
        input: [
          { ...replay, tools: [historyOnly] },
          expect.objectContaining({
            type: 'function_call',
            id: 'fc_prev',
            call_id: 'call_prev',
            name: 'exec',
            arguments: JSON.stringify({ input: 'text("prev")' }),
          }),
          expect.objectContaining({
            type: 'function_call_output',
            id: 'fco_prev',
            call_id: 'call_prev',
            output: 'prev',
          }),
        ],
      });

      const imageBody = JSON.stringify({ model: 'gpt-image-2', prompt: 'draw a cat' }, null, 2);
      const imageRes = await fetch(`${endpoint}/_cindy/custom-provider/${route.routeId}/images/generations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: imageBody,
      });
      expect(imageRes.status).toBe(200);
      expect(received[1]?.body).toBe(imageBody);
    } finally {
      await host.releaseCodexCustomContextProxy('ns-exec-compat');
      await host.disposeCodexProxy();
      host.setCodexAppliedCustomProviderRoutes([]);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('selects namespaced smart children before routing, preserving lineage and frozen authorization', async () => {
    const received: Array<{ path: string; body: Record<string, unknown>; key: string; account: unknown }> = [];
    const upstream = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received.push({ path: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString()),
        key: String(req.headers.authorization), account: req.headers['chatgpt-account-id'] });
      const input = received.at(-1)?.body.input as Array<{ call_id?: string }>;
      const overlong = (input?.[0]?.call_id?.length ?? 0) > 64;
      res.writeHead(overlong ? 400 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(overlong
        ? { error: { message: "Invalid 'input[0].call_id': maximum length 64." } } : {}));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost(true);
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    mockState.createAnthropicCompatProxy.mockImplementationOnce(actual.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const routing = await import('../provider-route.js');
    const sessions = await import('../session-provider-store.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const providers = ['parent', 'child', 'nested'].map(id => buildUserProvider({
      id: `cprov-${id}`, name: id, runtimes: { codex: {
        baseUrl: `${endpoint}/${id}`, wireProtocol: 'openai-responses', supportsImageGeneration: true,
        models: [
          { id: `${id}-model`, name: id, reasoning: true, reasoningEfforts: ['high'] },
          ...(id === 'parent' ? [{ id: 'second-parent-model', name: 'Second', reasoning: true, reasoningEfforts: ['high'] as Array<'high'> }] : []),
        ],
      } },
    }));
    const catalog = { ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, ...providers] };
    setActiveCatalog(catalog);
    const readKey = vi.fn((id: string) => `synthetic-${id}`);
    routing.setCustomProviderKeyReader(readKey);
    const routes = deriveCodexCustomProviderRoutes(catalog);
    const parent = routes.find(route => route.providerId === 'cprov-parent')!;
    const candidates = providers.map(provider => ({ providerId: provider.id,
      catalogModel: provider.models.codex![0]!.id, reasoningEffort: 'high' as const }));
    sessions.setSessionProvider('smart-source', 'cprov-parent');
    const register = (fixed = false) => host.registerComposed('smart-source', 'root', 'fixture', {
      smartSubagentRoutes: candidates,
      ...(fixed ? { subagentRoute: candidates[1] } : {}),
    });
    register();
    try {
      await host.ensureCodexCustomContextProxyReady('smart-namespace', 'provider-oauth', routes);
      const proxy = host.getCodexCustomContextProxyEndpoint('smart-namespace');
      const post = async (model: string, thread: string, parentThread?: string, kind = 'collab_spawn', routeId = parent.routeId, input: unknown[] = []) => {
        const response = await fetch(`${proxy}/_cindy/custom-provider/${routeId}/responses`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': thread,
            'chatgpt-account-id': 'must-not-leak',
            ...(parentThread ? { 'x-codex-parent-thread-id': parentThread, 'x-openai-subagent': kind } : {}) },
          body: JSON.stringify({ model, input, vendor_field: 'retain', reasoning: { effort: 'low', summary: 'auto' } }),
        });
        await response.text();
        return response.status;
      };
      expect(await post('child-model', 'child', 'root')).toBe(200);
      expect(received.at(-1)).toMatchObject({ path: '/child/responses', key: 'Bearer synthetic-cprov-child',
        account: undefined, body: { model: 'child-model', vendor_field: 'retain', reasoning: { effort: 'high', summary: 'auto' } } });
      expect(host.registerChildThread('root', 'child')).toBe(true);
      expect(await post('nested-model', 'grandchild', 'child')).toBe(200);
      expect(host.registerChildThread('child', 'grandchild')).toBe(true);
      expect(await post('nested-model', 'grandchild', 'child')).toBe(200);
      expect(received.at(-1)).toMatchObject({ path: '/nested/responses', key: 'Bearer synthetic-cprov-nested', body: { model: 'nested-model' } });
      expect(await post('parent-model', 'same-provider', 'root')).toBe(200);
      expect(received.at(-1)?.path).toBe('/parent/responses');
      expect(await post('parent-model', 'root')).toBe(200);
      expect(received.at(-1)?.body).toMatchObject({ model: 'parent-model', vendor_field: 'retain' });
      const before = received.length;
      readKey.mockClear();
      expect(await post('child-model', 'unknown-child', 'unknown-parent')).toBe(403);
      expect(await post('child-model', 'guardian', 'root', 'guardian')).toBe(403);
      expect(await post('child-model', 'unmarked')).toBe(403);
      expect(await post('foreign-model', 'unselected', 'root')).toBe(403);
      expect(await post('child-model', 'forged', 'root', 'collab_spawn', 'bbbbbbbbbbbbbbbbbbbb')).toBe(403);
      expect(readKey).not.toHaveBeenCalled();
      const finish = routing.beginProviderRouteMutation('cprov-child');
      try { expect(await post('child-model', 'child', 'root')).toBe(503); }
      finally { finish.commit(); finish(); }
      expect(await post('child-model', 'child', 'root')).toBe(503);
      expect(received).toHaveLength(before);
      expect(readKey).not.toHaveBeenCalled();
      host.unregister('smart-source');
      expect(await post('child-model', 'child', 'root')).toBe(403);
      register(true);
      expect(await post('parent-model', 'locked', 'root')).toBe(200);
      expect(received.at(-1)).toMatchObject({ path: '/child/responses', body: { model: 'child-model', reasoning: { effort: 'high' } } });
      expect(await post('nested-model', 'locked-nested', 'locked')).toBe(200);
      expect(received.at(-1)?.body.model).toBe('child-model');
      host.unregister('smart-source');
      host.registerComposed('smart-source', 'root', 'fixture', {
        subagentRoute: { providerId: 'cprov-parent', catalogModel: 'second-parent-model', reasoningEffort: 'high' },
      });
      const long = 'x'.repeat(86);
      const history = [
        { type: 'function_call', call_id: long, name: 'probe', arguments: '{}' },
        { type: 'function_call_output', call_id: long, output: 'ok' },
      ];
      const firstHit = received.length;
      expect(await post('parent-model', 'same-provider-locked', 'root', 'collab_spawn', parent.routeId, history)).toBe(200);
      expect(received).toHaveLength(firstHit + 2);
      expect(await post('parent-model', 'same-provider-locked', 'root', 'collab_spawn', parent.routeId, history)).toBe(200);
      expect(received).toHaveLength(firstHit + 3);
      expect(received.slice(firstHit).map(entry => entry.body.model)).toEqual(Array(3).fill('second-parent-model'));
      for (const change of ['mutation', 'unregister'] as const) {
        host.unregister('smart-source');
        register();
        const count = received.length;
        readKey.mockImplementationOnce((id) => {
          if (change === 'mutation') {
            const done = routing.beginProviderRouteMutation(id); done.commit(); done();
          } else host.unregister('smart-source');
          return `synthetic-${id}`;
        });
        expect(await post('child-model', `read-race-${change}`, 'root')).toBe(503);
        expect(received).toHaveLength(count);
      }
    } finally {
      host.unregister('smart-source');
      sessions.clearSessionProvider('smart-source');
      await host.releaseCodexCustomContextProxy('smart-namespace');
      routing.setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('runs the existing xAI outbound chain once for authorized namespace escapes, like ordinary Responses', async () => {
    const received: Array<{ body: Record<string, unknown>; auth: unknown; account: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      received.push({ body: JSON.parse(Buffer.concat(chunks).toString()), auth: req.headers.authorization,
        account: req.headers['chatgpt-account-id'] });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const host = await freshCodexProxyHost();
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    mockState.createAnthropicCompatProxy.mockImplementationOnce(actual.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const catalog = await import('../active-catalog.js');
    const routing = await import('../provider-route.js');
    const sessions = await import('../session-provider-store.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { selectCodexSmartSubagentCandidates } = await import('../codex-smart-subagent-routing.js');
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const parent = buildUserProvider({ id: 'cprov-wire', name: 'Synthetic parent', runtimes: { codex: {
      baseUrl: endpoint, wireProtocol: 'openai-responses', supportsImageGeneration: true,
      models: [{ id: 'api-parent', name: 'Parent', reasoningEfforts: ['high'] }],
    } } });
    const xai = structuredClone(BUNDLED_CATALOG.providers.find(provider => provider.id === 'xai')!);
    xai.routing.codex!.upstream = endpoint;
    catalog.setActiveCatalog({ ...BUNDLED_CATALOG, providers: [parent, xai] });
    routing.setCustomProviderKeyReader(() => 'synthetic-parent');
    const readOAuth = vi.fn(async () => 'synthetic-xai');
    routing.setProviderOAuthTokenReader(readOAuth);
    const candidates = selectCodexSmartSubagentCandidates([parent, xai].map(provider => ({ ...provider, connected: true, agents: ['codex'] })),
      { allowChatGptOAuth: true, oauthProviderId: parent.id });
    expect(candidates.some(candidate => candidate.providerId === 'xai' && candidate.model.id === 'xai/grok-4.7')).toBe(true);
    const routes = deriveCodexCustomProviderRoutes(catalog.getActiveCatalog());
    const route = routes.find(item => item.providerId === parent.id)!;
    sessions.setSessionProvider('wire-source', parent.id);
    const register = () => host.registerComposed('wire-source', 'wire-root', 'synthetic', {
      smartSubagentRoutes: candidates.map(candidate => ({ providerId: candidate.providerId, catalogModel: candidate.model.id, reasoningEffort: 'high' })),
    });
    register();
    let release = () => {};
    try {
      await host.ensureCodexCustomContextProxyReady('wire-scope', 'provider-oauth', routes);
      const proxy = host.getCodexCustomContextProxyEndpoint('wire-scope');
      const namespace = `/_cindy/custom-provider/${route.routeId}/responses`;
      const body = { model: 'xai/grok-4.7', input: [], instructions: 'synthetic instructions',
        reasoning: { effort: 'low' }, tools: [{ type: 'namespace', name: 'multi_agent_v1', tools: [] }] };
      const post = async (url: string, payload = body, thread = 'wire-child', parentThread = 'wire-root') => {
        const response = await fetch(proxy + url, { method: 'POST', headers: {
          'content-type': 'application/json', 'thread-id': thread, 'chatgpt-account-id': 'must-not-leak',
          ...(parentThread ? { 'x-codex-parent-thread-id': parentThread, 'x-openai-subagent': 'collab_spawn' } : {}),
        }, body: JSON.stringify(payload) });
        await response.text(); return response.status;
      };
      expect(await post(namespace)).toBe(200);
      const escaped = received.at(-1)!;
      expect(escaped).toMatchObject({ auth: 'Bearer synthetic-xai', account: undefined,
        body: { model: 'grok-4.7', reasoning: { effort: 'high' }, tools: [{ type: 'x_search' }],
          input: [{ type: 'message', role: 'system', content: 'synthetic instructions' }] } });
      expect(escaped.body.tools).toEqual([{ type: 'x_search' }]);
      expect(escaped.body.input).toHaveLength(1);
      expect(readOAuth).toHaveBeenCalledTimes(1);
      expect(mockState.injectionTransform).toHaveBeenCalledTimes(1);
      expect(await post('/responses')).toBe(200);
      expect(received.at(-1)).toEqual(escaped);
      expect(readOAuth).toHaveBeenCalledTimes(2);
      expect(mockState.injectionTransform).toHaveBeenCalledTimes(2);
      const parentBody = { ...body, model: 'api-parent', reasoning: { effort: 'high' } };
      expect(await post(namespace, parentBody, 'wire-root', '')).toBe(200);
      expect(received.at(-1)?.body).toEqual(parentBody);
      expect(await post(namespace, parentBody, 'same-provider')).toBe(200);
      expect(received.at(-1)?.body).toEqual(parentBody);
      expect(mockState.injectionTransform).toHaveBeenCalledTimes(2);
      for (const change of ['mutation', 'unregister'] as const) {
        host.unregister('wire-source'); register();
        let entered!: () => void;
        const reading = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        readOAuth.mockImplementationOnce(async () => { entered(); await gate; return 'synthetic-xai'; });
        const count = received.length;
        const pending = post(namespace, body, `race-${change}`);
        await reading;
        if (change === 'mutation') {
          const finish = routing.beginProviderRouteMutation('xai'); finish.commit(); finish();
        } else host.unregister('wire-source');
        release();
        expect(await pending).toBe(503);
        expect(received).toHaveLength(count);
        expect(mockState.injectionTransform).toHaveBeenCalledTimes(2);
      }
      host.unregister('wire-source'); register();
      mockState.injectionTransform.mockImplementationOnce(() => {
        const finish = routing.beginProviderRouteMutation('xai'); finish.commit(); finish();
        return null;
      });
      const count = received.length;
      expect(await post(namespace, body, 'transform-race')).toBe(503);
      expect(received).toHaveLength(count);
      expect(mockState.injectionTransform).toHaveBeenCalledTimes(3);
      expect(readOAuth).toHaveBeenCalledTimes(5);
    } finally {
      release(); host.unregister('wire-source'); sessions.clearSessionProvider('wire-source');
      await host.releaseCodexCustomContextProxy('wire-scope');
      catalog.setActiveCatalog(BUNDLED_CATALOG); routing.setCustomProviderKeyReader(() => null);
      routing.setProviderOAuthTokenReader(async () => null);
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('owns every private custom Provider prefix before opaque body transforms', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210',
      dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const options = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0];
    expect(
      options.bypassRequestTransforms(
        {},
        {
          url: '/_cindy/custom-provider/0123456789abcdefabcd/images/edits',
        },
      ),
    ).toBe(true);
    expect(options.bypassRequestTransforms({}, { url: '/images/edits' })).toBe(false);
    expect(
      options.bypassRequestTransforms(
        {},
        {
          url: '/_cindy/custom-provider/0123456789abcdefabcd/responses',
        },
      ),
    ).toBe(false);
    expect(
      options.routeOpaqueRequestBody({
        url: '/_cindy/custom-provider%2F0123456789abcdefabcd%2Fimages%2Fedits',
      }),
    ).toBe(true);
    expect(options.routeOpaqueRequestBody({ url: '/images/edits' })).toBe(false);
  });
});

describe('official Subagents on external credential Hosts', () => {
  it('invalidates a captured official child decision when its scoped proxy retires', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined) });
    await host.ensureCodexCustomContextProxyReady('external-scope', 'provider-oauth', []);
    host.setCodexSubagentOAuthReader(async () => ({ accessToken: 'synthetic-child', accountId: 'fixture', canDispatch: () => true }));
    host.registerComposed('scoped-parent', 'scoped-parent-thread', 'fixture', {
      subagentRoute: { providerId: 'openai', catalogModel: 'gpt-5.4', reasoningEffort: 'high' },
    });
    try {
      const route = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.routingTransform;
      if (!route) throw new Error('missing scoped routing transform');
      const decision = await route({ model: 'gpt-5.4' }, { reqId: 1, method: 'POST', url: '/responses', headers: {
        'thread-id': 'scoped-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'scoped-parent-thread',
      } });
      expect(decision?.dispatchGenerationValid?.()).toBe(true);
      await host.releaseCodexCustomContextProxy('external-scope');
      expect(decision?.dispatchGenerationValid?.()).toBe(false);
    } finally { await host.disposeCodexProxy(); }
  });

  it.each(['env-key', 'provider-oauth'].flatMap((mode) => [false, true].map((revoked) => ({ mode, revoked }))))('reads host OAuth only for an explicit official child ($mode revoked=$revoked)', async ({ mode, revoked }) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const canDispatch = vi.fn(() => true);
    const reader = vi.fn(async () => {
      if (revoked) throw new Error('synthetic revoked OAuth');
      return { accessToken: 'synthetic-child-token', accountId: 'fixture-account', canDispatch };
    });
    host.setCodexSubagentOAuthReader(reader);
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    setSessionProvider('external-parent-session', 'external-fixture');
    host.registerComposed('external-parent-session', 'external-parent-thread', 'fixture', {
      subagentRoute: { providerId: 'openai', catalogModel: 'gpt-5.4', reasoningEffort: 'high' },
    });
    try {
      const parentRoutes = [{
        providerId: 'external-fixture', routeId: 'aaaaaaaaaaaaaaaaaaaa', modelProviderId: 'fixture',
        capabilities: {}, responseModels: ['custom-parent-model'], credentialRevision: 0,
        routing: { upstream: 'https://example.invalid', authStrategy: 'api-key-header' as const }, responseRoutingByModel: {}, responseEffortsByModel: {},
      }];
      const transform = host.createModelRoutingTransform(mode as 'env-key' | 'provider-oauth', parentRoutes);
      await transform({ model: 'custom-parent-model' }, {
        reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': 'external-parent-thread' },
      });
      expect(reader).not.toHaveBeenCalled();
      const decision = await transform({ model: 'gpt-5.4' }, {
        reqId: 2, method: 'POST', url: '/_cindy/custom-provider/aaaaaaaaaaaaaaaaaaaa/responses', headers: {
          'thread-id': 'official-child-thread', 'x-openai-subagent': 'collab_spawn',
          'x-codex-parent-thread-id': 'external-parent-thread',
        },
      });
      expect(reader).toHaveBeenCalledOnce();
      if (revoked) {
        expect(decision).toHaveProperty('localHandler');
      } else {
        expect(decision).toMatchObject({
          upstreamOverride: 'https://chatgpt.com/backend-api/codex',
          pathOverride: '/responses',
          headerOverride: { authorization: 'Bearer synthetic-child-token', 'chatgpt-account-id': 'fixture-account' },
          dispatchGenerationValid: expect.any(Function),
        });
        expect(decision?.dispatchGenerationValid?.()).toBe(true);
        host.unregister('external-parent-session');
        expect(decision?.dispatchGenerationValid?.()).toBe(false);
      }
    } finally {
      clearSessionProvider('external-parent-session');
      await host.disposeCodexProxy();
    }
  });
});


describe('external host proxy isolation', () => {
  it('keeps subscription WebSocket routing when an external HTTP host starts and retires', async () => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41011', dispose: vi.fn(async () => undefined) })
      .mockResolvedValueOnce({ url: 'http://127.0.0.1:41012', dispose: vi.fn(async () => undefined) });
    host.setCodexProxyAuthInjection('oauth-bearer');
    await host.ensureCodexProxyReady();
    try {
      await host.ensureCodexCustomContextProxyReady('local:external-auth:1', 'provider-oauth', []);
      const official = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      const external = mockState.createAnthropicCompatProxy.mock.calls[1][0];
      const context = { url: '/responses', headers: { 'thread-id': 'official-parent' } };
      expect(host.getCodexProxyAuthInjection()).toBe('oauth-bearer');
      expect(official.resolveWebSocketUpstream?.(context)).toBe('https://chatgpt.com/backend-api/codex');
      expect(external.resolveWebSocketUpstream?.(context)).toBeNull();
      await host.releaseCodexCustomContextProxy('local:external-auth:1');
      expect(official.resolveWebSocketUpstream?.(context)).toBe('https://chatgpt.com/backend-api/codex');
    } finally {
      await host.disposeCodexProxy();
    }
  });
});

describe('Codex gateway rejection observer', () => {
  it.each([
    ['gateway outbound', 401, `${XD_GATEWAY_BASE_URL}/v1`, { authorization: 'Bearer invalid-current' }, 'invalid-current'],
    ['gateway original', 401, `${XD_GATEWAY_BASE_URL}/v1`, undefined, 'invalid-old'],
    ['removed auth', 401, `${XD_GATEWAY_BASE_URL}/v1`, {}, null],
    ['success', 200, `${XD_GATEWAY_BASE_URL}/v1`, undefined, undefined],
    ['ChatGPT', 401, 'https://chatgpt.com/backend-api/codex', undefined, undefined],
    ['xAI', 401, 'https://api.x.ai/v1', undefined, undefined],
    ['custom', 401, 'https://custom.example/v1', undefined, undefined],
    ['same origin other base', 401, `${XD_GATEWAY_BASE_URL}/other`, undefined, undefined],
  ] as const)('%s', async (_name, status, upstreamBase, outboundHeaders, expected) => {
    const host = await freshCodexProxyHost();
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43210', dispose: vi.fn(async () => undefined),
    });
    await host.ensureCodexProxyReady();
    const observer = mockState.createAnthropicCompatProxy.mock.calls[0]?.[0]?.responseObserver;
    observer({ reqId: 1, method: 'POST', url: '/responses', upstreamBase, status,
      requestHeaders: { authorization: 'Bearer invalid-old' }, outboundHeaders,
      responseHeaders: {}, requestBody: Buffer.from('{}'),
    });
    if (expected === undefined) expect(mockState.reportCindyGatewayKeyRejected).not.toHaveBeenCalled();
    else expect(mockState.reportCindyGatewayKeyRejected).toHaveBeenCalledExactlyOnceWith(expected);
  });
});

it('omits unaddressable function outputs only on the XD Kimi Flash Responses route', async () => {
  const host = await freshCodexProxyHost(true);
  const { buildUserProvider } = await import('@cindy/model-providers');
  const { setCustomProviderKeyReader } = await import('../provider-route.js');
  const { setCustomProviders, setXdGatewayModels } = await import('../active-catalog.js');
  const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
  const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  const model = 'moonshotai/kimi-k3.2-flash';
  const other = 'gpt-5.6-sol';
  const call = { type: 'function_call', name: 'lookup', call_id: 'call_inventory', arguments: '{}' };
  const result = { type: 'function_call_output', call_id: call.call_id, output: 'in stock' };
  const standalone = { type: 'function_call_output', call_id: 'call_previous', output: 'preserve' };
  const user = { role: 'user', content: 'Continue' };
  const context = { type: 'function_call_output', output: 'saved context' };
  const history = [context, call, result, { ...context, call_id: '  ' }, { ...context, call_id: null }, standalone, user];
  const received: Array<{ path: string | undefined; model: string; input: unknown[] }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ path: req.url, model: body.model, input: body.input });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ output: [] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  mockState.gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  host.setCodexProxyAuthInjection('env-key');
  host.setCodexProxyGatewayKeyReader(() => 'fixture-key');
  setXdGatewayModels([{ id: model, agents: ['codex'] }, { id: other, agents: ['codex'] }]);
  const custom = buildUserProvider({
    id: 'cprov-kimi-history', name: 'Independent',
    runtimes: { codex: {
      baseUrl: mockState.gatewayBaseUrl + '/independent/v1',
      wireProtocol: 'openai-responses', models: [{ id: model, name: model }],
    } },
  });
  setCustomProviders([custom]);
  setCustomProviderKeyReader(() => 'fixture-key');
  host.registerComposed('session-kimi-custom', 'thread-kimi-custom', 'fixture');
  setSessionProvider('session-kimi-custom', custom.id);
  host.registerComposed('session-kimi-history', 'thread-kimi-history', 'fixture');
  setSessionProvider('session-kimi-history', 'xd');
  mockState.createAnthropicCompatProxy.mockImplementationOnce(options => real.createAnthropicCompatProxy({
    ...options, resolveOutboundProxy: () => null,
  }));
  try {
    await host.ensureCodexProxyReady();
    const send = async (target: string, path: string, input: unknown[], thread = 'thread-kimi-history') => {
      const response = await fetch(`${host.getCodexProxyEndpoint()}${path}`, {
        method: 'POST',
        headers: { 'thread-id': thread, 'content-type': 'application/json', authorization: 'Bearer fixture-key' },
        body: JSON.stringify({ model: target, input }),
      });
      await response.text();
      expect(response.status).toBe(200);
    };
    await send(other, '/responses', history);
    await send(model, '/responses', history);
    await send(model, '/responses/compact', history);
    await send(model, '/responses', [call, result, user]);
    await send(model, '/responses', history, 'thread-kimi-custom');
    expect(received).toEqual([
      { path: '/v1/responses', model: other, input: history },
      { path: '/v1/responses', model, input: [call, result, standalone, user] },
      { path: '/v1/responses/compact', model, input: [call, result, standalone, user] },
      { path: '/v1/responses', model, input: [call, result, user] },
      { path: '/independent/v1/responses', model, input: history },
    ]);
  } finally {
    await host.disposeCodexProxy();
    clearSessionProvider('session-kimi-history');
    host.unregister('session-kimi-history');
    host.unregister('session-kimi-custom');
    clearSessionProvider('session-kimi-custom');
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
    host.clearCodexProxyAuthInjection();
    host.setCodexProxyGatewayKeyReader(() => null);
    setXdGatewayModels([]);
    mockState.gatewayBaseUrl = '';
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('downgrades only tool images on XD text-only Responses routes', async () => {
  const host = await freshCodexProxyHost(true);
  const { buildUserProvider } = await import('@cindy/model-providers');
  const { setCustomProviderKeyReader } = await import('../provider-route.js');
  const { setCustomProviders, setXdGatewayModels } = await import('../active-catalog.js');
  const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
  const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  const textModel = 'gpt-5.6-sol';
  const prefixedModel = `codex/${textModel}`;
  const image = { type: 'input_image', image_url: 'data:image/png;base64,aW1hZ2U=' };
  const user = { type: 'message', role: 'user', content: [image] };
  const call = { type: 'function_call', name: 'view_image', call_id: 'call_screenshot', arguments: '{}' };
  const caption = { type: 'input_text', text: 'Screenshot captured' };
  const tool = { type: 'function_call_output', call_id: call.call_id, output: [caption, image] };
  const customCall = { type: 'custom_tool_call', name: 'screenshot', call_id: 'call_custom', input: '' };
  const custom = { type: 'custom_tool_call_output', call_id: customCall.call_id, output: [image, caption] };
  const omitted = { type: 'input_text', text: expect.stringMatching(/image omitted/i) };
  const received: Array<{ path: string | undefined; model: string; input: unknown[] }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ path: req.url, model: body.model, input: body.input });
    const rejected = req.url === '/v1/responses' && body.model === textModel && JSON.stringify(body.input).includes('"input_image"');
    res.writeHead(rejected ? 400 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(rejected ? { error: { message: 'expected text' } } : { output: [] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  mockState.gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  host.setCodexProxyAuthInjection('env-key');
  host.setCodexProxyGatewayKeyReader(() => 'fixture-key');
  const other = buildUserProvider({
    id: 'cprov-screenshot', name: 'Screenshot fixture',
    runtimes: {
      codex: {
        baseUrl: mockState.gatewayBaseUrl + '/other/v1',
        wireProtocol: 'openai-responses',
        models: [{ id: textModel, name: textModel }],
      },
    },
  });
  setCustomProviders([other]);
  setCustomProviderKeyReader(() => 'fixture-key');
  host.registerComposed('session-other', 'thread-other', 'fixture');
  setSessionProvider('session-other', other.id);
  setXdGatewayModels([
    { id: textModel, agents: ['codex'], modalities: { input: ['text'], output: ['text'] } },
    { id: prefixedModel, agents: ['codex'], modalities: { input: ['text', 'image'], output: ['text'] } },
  ]);
  host.registerComposed('session-2907', 'thread-2907', 'fixture');
  setSessionProvider('session-2907', 'xd');
  mockState.createAnthropicCompatProxy.mockImplementationOnce(options => real.createAnthropicCompatProxy({
    ...options, resolveOutboundProxy: () => null,
  }));
  try {
    await host.ensureCodexProxyReady();
    const send = async (model: string, input: unknown[], thread = 'thread-2907') => {
      const response = await fetch(`${host.getCodexProxyEndpoint()}/responses`, {
        method: 'POST',
        headers: { 'thread-id': thread, 'content-type': 'application/json', authorization: 'Bearer fixture-key' },
        body: JSON.stringify({ model, input }),
      });
      await response.text();
      return { status: response.status, ...received.at(-1) };
    };
    expect(await send(textModel, [call, tool])).toEqual({
      status: 200, path: '/v1/responses', model: textModel,
      input: [call, { ...tool, output: [caption, omitted] }],
    });
    expect(await send(textModel, [user])).toEqual({
      status: 400, path: '/v1/responses', model: textModel, input: [user],
    });
    expect(await send(prefixedModel, [call, tool, user])).toEqual({
      status: 200, path: '/v1/responses', model: prefixedModel, input: [call, tool, user],
    });
    expect(await send(textModel, [call, tool], 'thread-other')).toEqual({
      status: 200, path: '/other/v1/responses', model: textModel, input: [call, tool],
    });
    setXdGatewayModels([{ id: textModel, agents: ['codex'], modalities: { input: ['text'], output: ['text'] } }]);
    expect(await send(prefixedModel, [customCall, custom])).toEqual({
      status: 200, path: '/v1/responses', model: prefixedModel,
      input: [customCall, { ...custom, output: [omitted, caption] }],
    });
    expect(received).toHaveLength(5);
  } finally {
    await host.disposeCodexProxy();
    clearSessionProvider('session-2907');
    clearSessionProvider('session-other');
    host.unregister('session-2907');
    host.unregister('session-other');
    host.clearCodexProxyAuthInjection();
    setCustomProviderKeyReader(() => null);
    setCustomProviders([]);
    setXdGatewayModels([]);
    mockState.gatewayBaseUrl = '';
    host.setCodexProxyGatewayKeyReader(() => null);
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('repairs stale gateway bearer on the next HTTP request after a 401', async () => {
  const host = await freshCodexProxyHost();
  const real = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  let currentKey = 'invalid-old';
  const replacedKeys = new Set<string>();
  const receivedCurrent: boolean[] = [];
  const upstream = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const accepted = req.headers.authorization === 'Bearer invalid-current';
    receivedCurrent.push(accepted);
    res.writeHead(accepted ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(accepted ? { models: [] } : { error: { message: 'synthetic rejection' } }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  mockState.gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  host.setCodexProxyAuthInjection('env-key');
  host.setCodexProxyGatewayKeyReader(() => currentKey, key => replacedKeys.has(key));
  mockState.reportCindyGatewayKeyRejected.mockImplementation(usedKey => {
    if (usedKey !== currentKey) return;
    replacedKeys.add(currentKey);
    currentKey = 'invalid-current';
  });
  mockState.createAnthropicCompatProxy.mockImplementationOnce(options => real.createAnthropicCompatProxy({
    ...options, resolveOutboundProxy: () => null,
  }));
  try {
    await host.ensureCodexProxyReady();
    const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value;
    const send = async (path: string, key = 'invalid-old') => {
      const response = await fetch(`${proxy.url}${path}`, {
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        ...(path === '/responses' ? { method: 'POST', body: JSON.stringify({ model: 'gpt-5.5', input: [] }) } : {}),
      });
      await response.text();
      return response.status;
    };
    expect(await send('/models')).toBe(401);
    expect(mockState.reportCindyGatewayKeyRejected).toHaveBeenCalledExactlyOnceWith('invalid-old');
    expect(await send('/models')).toBe(200);
    expect(await send('/responses')).toBe(200);
    expect(await send('/models', 'invalid-unknown')).toBe(401);
    expect(receivedCurrent).toEqual([false, true, true, false]);
  } finally {
    await host.disposeCodexProxy();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    host.setCodexProxyGatewayKeyReader(() => null);
    mockState.gatewayBaseUrl = '';
    mockState.reportCindyGatewayKeyRejected.mockReset();
  }
});

it.each(['openai-chat', 'anthropic-messages'].flatMap(wireProtocol =>
  [false, true].flatMap(child => ['refresh-failed', 'connection-changed'].map(change => ({ wireProtocol, child, change }))),
))('keeps OAuth bridge failures local ($wireProtocol, child=$child, $change)', async ({ wireProtocol, child, change }) => {
  const host = await freshCodexProxyHost();
  const { buildUserProvider } = await import('@cindy/model-providers');
  const { setCustomProviders } = await import('../active-catalog.js');
  const routing = await import('../provider-route.js');
  const sessions = await import('../session-provider-store.js');
  setCustomProviders([buildUserProvider({ id: 'refresh-refusal', name: 'Refresh refusal',
    auth: { method: 'oauth', oauth: { authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'https://auth.example/token', clientId: 'fixture', scopes: 'openid' } },
    runtimes: { codex: { baseUrl: 'https://provider.example/v1', wireProtocol: wireProtocol as 'openai-chat' | 'anthropic-messages', models: [{ id: 'fixture-model', name: 'Fixture' }] } },
  })]);
  host.registerComposed('refresh-refusal-session', 'refresh-parent', 'fixture',
    child ? { subagentRoute: { providerId: 'refresh-refusal', catalogModel: 'fixture-model' } } : undefined);
  sessions.setSessionProvider('refresh-refusal-session', child ? 'openai' : 'refresh-refusal');
  host.setCodexProxyAuthInjection('oauth-bearer');
  routing.setOAuthTokenReader(async () => {
    await Promise.resolve();
    if (change === 'refresh-failed') throw new Error('provider_oauth_refresh_failed');
    const finish = routing.beginProviderRouteMutation('refresh-refusal');
    finish.commit(); finish();
    return 'fake-new-login';
  });
  const before = mockState.createPiProviderFetch.mock.calls.length;
  try {
    const decision = await host.createModelRoutingTransform()({ model: child ? 'gpt-5.6-sol' : 'fixture-model', input: [] }, {
      reqId: 7942, method: 'POST', url: '/responses', headers: child ? {
        'thread-id': 'refresh-child', 'x-openai-subagent': 'collab_spawn', 'x-codex-parent-thread-id': 'refresh-parent',
      } : { 'thread-id': 'refresh-parent' },
    });
    expect(decision?.upstreamOverride).toBeUndefined();
    expect(await runLocalRefusal(decision)).toMatchObject({ status: 503, body: { error: { code: 'provider_oauth_refresh_failed' } } });
    expect(mockState.createPiProviderFetch).toHaveBeenCalledTimes(before);
  } finally {
    routing.setOAuthTokenReader(() => null);
    sessions.clearSessionProvider('refresh-refusal-session');
    setCustomProviders([]);
    await host.disposeCodexProxy();
  }
});

it('attests a local request size rejection only for the matched parent Responses turn', async () => {
  const host = await freshCodexProxyHost();
  mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43211', dispose: vi.fn() });
  await host.ensureCodexProxyReady();
  host.registerComposed('body-limit-session', 'body-limit-thread', '');
  const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
  const headers = {
    'thread-id': 'body-limit-thread',
    'x-codex-turn-metadata': JSON.stringify({ thread_id: 'body-limit-thread', turn_id: 'body-limit-turn', request_kind: 'turn' }),
  };
  const ctx = { method: 'POST', url: '/v1/responses', headers };
  const measurement = { observedBytes: 48_000_000, limitBytes: 44_040_192, measurement: 'lower-bound' as const };
  try {
    expect(proxy.attestLocalRequestBodyLimit({ ...ctx, url: '/v1/responses/compact' }, measurement)).toBeUndefined();
    expect(proxy.attestLocalRequestBodyLimit({ ...ctx, headers: { ...headers, 'x-openai-subagent': 'fixture' } }, measurement)).toBeUndefined();
    const receipt: string = proxy.attestLocalRequestBodyLimit(ctx, measurement);
    expect(receipt).toMatch(/^cindy-body-limit-[0-9a-f-]{36}$/);
    expect(host.getCodexLocalRequestBodyLimit('body-limit-session', 'body-limit-thread', 'body-limit-turn', receipt)).toEqual(measurement);
    expect(host.getCodexLocalRequestBodyLimit('body-limit-session', 'body-limit-thread', 'other-turn', receipt)).toBeUndefined();
    expect(host.getCodexLocalRequestBodyLimit('other-session', 'body-limit-thread', 'body-limit-turn', receipt)).toBeUndefined();
    expect(host.getCodexLocalRequestBodyLimit('body-limit-session', 'body-limit-thread', 'body-limit-turn', 'wrong')).toBeUndefined();
    expect(proxy.attestLocalRequestBodyLimit({ ...ctx, headers: { ...headers } }, measurement)).toBeUndefined();
    expect(host.getCodexLocalRequestBodyLimit('body-limit-session', 'body-limit-thread', 'body-limit-turn', receipt)).toBeUndefined();
  } finally {
    host.unregister('body-limit-session');
    await host.disposeCodexProxy();
  }
});

it('keeps SSE server failures scoped to a recent, unambiguous Responses attempt', async () => {
  const host = await freshCodexProxyHost();
  mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43211', dispose: vi.fn() });
  await host.ensureCodexProxyReady();
  host.registerComposed('session-a', 'thread-a', '');
  host.registerComposed('session-b', 'thread-b', '');
  const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
  let reqId = 0;
  const start = async (threadId: string, turnId: string | null, status = 200) => {
    const requestHeaders = { 'thread-id': threadId, 'x-codex-turn-metadata': JSON.stringify({
      thread_id: threadId, turn_id: turnId, request_kind: 'turn',
    }) };
    const ctx = { method: 'POST', url: '/v1/responses', reqId: ++reqId };
    await proxy.routingTransform({}, { ...ctx, headers: requestHeaders });
    const sink = proxy.responseObserver({ ...ctx, status, requestHeaders, upstreamBase: 'https://example.test',
      responseHeaders: { 'content-type': 'text/event-stream' }, requestBody: Buffer.from('{}') });
    return { ...sink, settle: () => {
      sink?.onEnd?.();
      for (const transform of proxy.transformRequest) transform.onRequestSettled?.(ctx.reqId);
    } };
  };
  const failure = Buffer.from('data: {"type":"response.failed","response":{"error":{"code":"server_error"}}}\n\n');
  const observed = (turn: string) => host.hasCodexUpstreamServerError('session-a', 'thread-a', turn);
  try {
    const large = await start('thread-a', 'turn-large');
    const delta = Buffer.from('data: {"type":"response.output_text.delta","delta":"' + ' '.repeat(65536) + '"}\n\n');
    for (let i = 0; i < 32; i++) large.onData?.(delta);
    large.onData?.(failure);
    large.settle();
    expect(observed('turn-large')).toBe(true);
    const first = await start('thread-a', 'turn-1');
    const nextTurn = await start('thread-a', 'turn-2');
    const other = await start('thread-b', 'turn-1');
    first?.onData?.(failure);
    expect(observed('turn-1')).toBe(true);
    expect(observed('turn-2')).toBe(false);
    expect(host.hasCodexUpstreamServerError('session-b', 'thread-a', 'turn-1')).toBe(false);
    expect(host.hasCodexUpstreamServerError('session-b', 'thread-b', 'turn-1')).toBe(false);
    first.settle();
    nextTurn.onData?.(failure);
    nextTurn.settle();
    expect(observed('turn-1')).toBe(true);
    expect(observed('turn-2')).toBe(true);
    other.settle();
    const now = performance.now();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now + 60_000);
    try { expect(observed('turn-1')).toBe(false); } finally { clock.mockRestore(); }
    const older = await start('thread-a', 'turn-1');
    const newer = await start('thread-a', 'turn-1');
    newer?.onData?.(failure);
    older?.onData?.(failure);
    expect(observed('turn-1')).toBe(false);
    older.settle();
    newer.settle();
    const unavailable = await start('thread-a', 'turn-1', 503);
    unavailable.settle();
    const recovered = await start('thread-a', 'turn-1');
    recovered.onData?.(failure);
    recovered.settle();
    expect(observed('turn-1')).toBe(true);
    const unknown = await start('thread-a', null);
    unknown.onData?.(failure);
    unknown.settle();
    expect(observed('turn-1')).toBe(false);
    const partial = await start('thread-a', 'turn-2');
    partial?.onData?.(failure.subarray(0, -2));
    partial.settle();
    expect(observed('turn-2')).toBe(false);
  } finally {
    host.unregister('session-a');
    host.unregister('session-b');
    await host.disposeCodexProxy();
  }
});

it.each([
  ['nested type', { error: { type: 'budget_exceeded' } }],
  ['nested code', { error: { code: 'budget_exceeded' } }],
  ['flat type', { type: 'budget_exceeded', message: 'ExceededBudget' }],
  ['flat code', { code: 'budget_exceeded' }],
] as const)('keeps the budget request ID only for an explicit 429 on the matching attempt (%s)', async (_label, budgetBody) => {
  const host = await freshCodexProxyHost();
  mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43211', dispose: vi.fn() });
  await host.ensureCodexProxyReady();
  host.registerComposed('session-a', 'thread-a', '');
  host.registerComposed('session-b', 'thread-b', '');
  const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
  let sequence = 0;
  const start = async (thread: string, id: string, body: Record<string, unknown>, shouldRetry?: string) => {
    const requestHeaders = { 'thread-id': thread, 'x-codex-turn-metadata': JSON.stringify({
      thread_id: thread, turn_id: 'turn', request_kind: 'turn',
    }) };
    const ctx = { method: 'POST', url: '/v1/responses', reqId: ++sequence };
    await proxy.routingTransform({}, { ...ctx, headers: requestHeaders });
    const sink = proxy.responseObserver({ ...ctx, status: 429, requestHeaders, upstreamBase: 'https://example.test',
      responseHeaders: { 'content-type': 'application/json', 'x-request-id': id, ...(shouldRetry ? { 'x-should-retry': shouldRetry } : {}) }, requestBody: Buffer.from('{}') });
    return () => {
      sink?.onData?.(Buffer.from(JSON.stringify(body)));
      sink?.onEnd?.();
      for (const transform of proxy.transformRequest) transform.onRequestSettled?.(ctx.reqId);
    };
  };
  try {
    const a = await start('thread-a', 'request-a', budgetBody);
    const b = await start('thread-b', 'request-b', { type: 'rate_limit_exceeded', message: 'budget_exceeded' });
    b();
    a();
    expect(host.getCodexBudgetResponse('session-a', 'thread-a', 'turn')).toEqual({ requestId: 'request-a' });
    expect(host.getCodexBudgetResponse('session-a', 'thread-b', 'turn')).toBeUndefined();
    expect(host.getCodexBudgetResponse('session-b', 'thread-b', 'turn')).toBeUndefined();
    (await start('thread-a', '', budgetBody, 'false'))();
    expect(host.getCodexBudgetResponse('session-a', 'thread-a', 'turn')).toEqual({ requestId: null });
    (await start('thread-a', '', budgetBody, 'true'))();
    expect(host.getCodexBudgetResponse('session-a', 'thread-a', 'turn')).toBeUndefined();
    const stale = await start('thread-a', 'stale', budgetBody);
    const current = await start('thread-a', 'current', { error: { type: 'rate_limit_exceeded' } });
    current();
    stale();
    expect(host.getCodexBudgetResponse('session-a', 'thread-a', 'turn')).toBeUndefined();
  } finally {
    host.unregister('session-a');
    host.unregister('session-b');
    await host.disposeCodexProxy();
  }
});

describe('Codex HTTP 429 budget responses', () => {
  const cases = [
    { name: 'budget', error: { type: 'budget_exceeded', code: '429' }, rewritten: true },
    {
      name: 'budget with gateway metadata',
      error: {
        type: 'budget_exceeded', code: '429', param: null,
        budget: { scope: 'tag', reset_at: '2026-12-31T16:00:00Z' },
        future_field: { values: ['preserved', 42] },
      },
      rewritten: true,
    },
    { name: 'balance', error: { type: 'insufficient_balance_error', code: '429' }, rewritten: true },
    { name: 'budget code', error: { code: 'budget_exceeded' }, rewritten: true },
    { name: 'rate limit', error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' }, rewritten: false },
    { name: 'untyped', error: { code: '429' }, rewritten: false },
    { name: 'top-level budget', error: { type: 'budget_exceeded', code: '429' }, rewritten: true, flat: true },
    {
      name: 'top-level budget with metadata',
      error: { type: 'budget_exceeded', code: '429', budget: { scope: 'user', reset_at: '2026-12-31T16:00:00Z' } },
      rewritten: true, flat: true,
    },
    { name: 'top-level balance', error: { type: 'insufficient_balance_error', code: '429' }, rewritten: true, flat: true },
    { name: 'top-level budget code', error: { code: 'budget_exceeded' }, rewritten: true, flat: true },
    { name: 'top-level rate limit', error: { type: 'rate_limit_error', code: 'rate_limit_exceeded' }, rewritten: false, flat: true },
  ] as const;

  async function withGateway(
    error: { type?: string; code: string; [field: string]: unknown },
    run: (url: string, host: Awaited<ReturnType<typeof freshCodexProxyHost>>) => Promise<void>,
    { compressed = false, flat = false }: { compressed?: boolean; flat?: boolean } = {},
  ): Promise<number> {
    const host = await freshCodexProxyHost();
    const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
    let requests = 0;
    const upstream = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      requests++;
      const raw = Buffer.from(JSON.stringify(flat
        ? { message: 'Gateway rejected the request.', ...error }
        : { error: { message: 'Gateway rejected the request.', ...error } }));
      const body = compressed ? gzipSync(raw) : raw;
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
        ...(compressed ? { 'content-encoding': 'gzip' } : {}),
      });
      res.end(body);
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    mockState.createAnthropicCompatProxy.mockImplementationOnce((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
      actual.createAnthropicCompatProxy({
        ...opts,
        upstream: upstreamUrl,
        resolveOutboundProxy: () => null,
        routingTransform: async (body, ctx) => ({
          ...(await opts.routingTransform?.(body, ctx)), upstreamOverride: upstreamUrl,
        }),
      }));
    try {
      await host.ensureCodexProxyReady();
      const proxy = await mockState.createAnthropicCompatProxy.mock.results[0].value as { url: string };
      await run(proxy.url, host);
      return requests;
    } finally {
      host.unregister('budget-session');
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  }

  it.each([
    ...cases.map(test => ({ ...test, path: '/v1/responses', flat: 'flat' in test, compressed: test.rewritten })),
    { ...cases[0], name: 'budget from another path', path: '/v1/responses/compact', rewritten: false, compressed: false, flat: false },
  ])('preserves the response except for the standard code on $name', async ({ error, rewritten, path: requestPath, compressed, flat }) => {
    const requests = await withGateway(error, async (url, host) => {
      host.registerComposed('budget-session', 'budget-thread', '');
      const response = await fetch(url + requestPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'thread-id': 'budget-thread',
          'x-codex-turn-metadata': JSON.stringify({ thread_id: 'budget-thread', turn_id: 'budget-turn', request_kind: 'turn' }),
        },
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hello' }),
      });
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('content-encoding')).toBeNull();
      const errorBody = { message: 'Gateway rejected the request.', ...error, code: rewritten ? 'insufficient_quota' : error.code };
      expect(await response.text()).toBe(JSON.stringify(rewritten || !flat ? { error: errorBody } : errorBody));
      expect(host.getCodexBudgetResponse('budget-session', 'budget-thread', 'budget-turn'))
        .toEqual(rewritten ? { normalized: true } : undefined);
    }, { compressed, flat: flat === true });
    expect(requests).toBe(1);
  });

  it('uses the remaining seconds when the reset clock names the current minute', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const model = 'synthetic-model';
    const upstream = 'https://synthetic.example/v1';
    setCustomProviders([buildUserProvider({ id: 'reset-provider', name: 'Synthetic', runtimes: {
      codex: { baseUrl: upstream, wireProtocol: 'openai-responses', models: [{ id: model, name: model }] },
    } })]);
    setCustomProviderKeyReader(() => 'synthetic-key');
    setSessionProvider('reset-session', 'reset-provider');
    host.registerComposed('reset-session', 'reset-thread', '');
    mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43210', dispose: vi.fn() });
    const now = new Date(2026, 0, 1, 19, 50, 5).getTime();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await host.ensureCodexProxyReady();
      const proxy = mockState.createAnthropicCompatProxy.mock.calls[0][0];
      const headers = { 'thread-id': 'reset-thread' };
      await proxy.routingTransform({ model, input: [] }, { reqId: 1, method: 'POST', url: '/v1/responses', headers });
      const rewrite = proxy.rewriteErrorResponse({ reqId: 1, method: 'POST', url: '/v1/responses', upstreamBase: upstream,
        status: 429, requestHeaders: headers, responseHeaders: { 'content-type': 'application/json' }, requestBody: Buffer.alloc(0) });
      const cases: Array<{ now: number; message: string; seconds?: unknown; absolute?: number; expected?: number }> = [
        { now: now - 5_000, message: 'Try again at 7:50 PM.', seconds: 25, expected: (now + 20_000) / 1000 },
        { now, message: 'Try again at 7:50 PM.', seconds: 25, expected: (now + 25_000) / 1000 },
        { now, message: 'Try again at 7:50 PM.', seconds: 0 },
        { now, message: 'Try again at 7:50 PM.' },
        { now, message: 'Try again at 7:50 PM.', seconds: -1 },
        { now, message: 'Try again at 7:50 PM.', seconds: '25' },
        { now, message: 'Try again at 7:50 PM.', seconds: 90 },
        { now, message: 'Try again at 7:51 PM.', seconds: 0, expected: (now + 55_000) / 1000 },
        { now, message: 'Try again at 7:50 PM.', seconds: 25, absolute: (now + 300_000) / 1000 },
        { now: new Date(2026, 0, 1, 23, 59, 5).getTime(), message: 'Try again at 12:01 AM.',
          expected: new Date(2026, 0, 2, 0, 1).getTime() / 1000 },
      ];
      for (const entry of cases) {
        clock.mockReturnValue(entry.now);
        const error = { type: 'usage_limit_reached', message: entry.message,
          ...(entry.seconds !== undefined ? { resets_in_seconds: entry.seconds } : {}),
          ...(entry.absolute !== undefined ? { resets_at: entry.absolute } : {}) };
        const result = rewrite(Buffer.from(JSON.stringify({ error })));
        if (entry.expected === undefined) expect(result).toBeNull();
        else expect(JSON.parse(result.toString())).toEqual({ error: { ...error, resets_at: entry.expected } });
      }
    } finally {
      clock.mockRestore();
      clearSessionProvider('reset-session');
      setCustomProviders([]);
      host.unregister('reset-session');
      await host.disposeCodexProxy();
    }
  });

  it('does not add a reset time for a text-only usage limit outside local custom Responses', async () => {
    const error = {
      type: 'usage_limit_reached', code: 'usage_limit_reached',
      message: 'The usage limit has been reached. Try again at 7:50 PM.',
    };
    const requests = await withGateway(error, async (url, host) => {
      host.registerComposed('budget-session', 'budget-thread', '');
      const response = await fetch(url + '/v1/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'thread-id': 'budget-thread',
          'x-codex-turn-metadata': JSON.stringify({ thread_id: 'budget-thread', turn_id: 'budget-turn', request_kind: 'turn' }),
        },
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hello' }),
      });
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error });
    });
    expect(requests).toBe(1);
  });

});

it('captures upstream capacity signals on WebSocket inbound frames and HTTP 503 responses without leaking bodies', async () => {
  const host = await freshCodexProxyHost();
  const { extractCodexUpstreamCapacitySignal } = await import('../codex-proxy-host.js');
  mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43211', dispose: vi.fn() });
  await host.ensureCodexProxyReady();
  host.registerComposed('cap-session', 'cap-root', '');
  host.registerChildThread('cap-root', 'cap-child');
  const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];

  expect(extractCodexUpstreamCapacitySignal({
    type: 'response.output_text.delta',
    delta: 'Selected model is at capacity.',
  })).toBeNull();
  expect(extractCodexUpstreamCapacitySignal(
    {
      type: 'response.failed',
      response: {
        error: {
          code: 'server_is_overloaded',
          message: 'Selected model is at capacity. token=secret-value',
          retry_after_seconds: 340,
        },
      },
    },
    { status: 503, now: 10_000 },
  )).toEqual({
    code: 'server_is_overloaded',
    status: 503,
    retryAfterMs: 340_000,
    observedAt: 10_000,
  });
  expect(extractCodexUpstreamCapacitySignal(
    {
      type: 'response.failed',
      response: {
        error: {
          code: 'server_overloaded',
          message: 'Server overloaded; retry later.',
          retry_after_seconds: 360,
        },
      },
    },
    { now: 12_000 },
  )).toEqual({
    code: 'server_overloaded',
    retryAfterMs: 360_000,
    observedAt: 12_000,
  });
  expect(extractCodexUpstreamCapacitySignal(
    { type: 'error', error: { message: 'Server overloaded; retry later.' } },
    { now: 12_000 },
  )).toEqual({
    code: 'at_capacity',
    observedAt: 12_000,
  });

  const pushed: Array<{ threadId: string; signal: { code: string; status?: number; retryAfterMs?: number } }> = [];
  const unsubscribe = host.subscribeCodexUpstreamCapacity('cap-session', (event) => {
    pushed.push(event);
  });

  const makeServerWsFrame = (payload: string): Buffer => {
    const body = Buffer.from(payload, 'utf8');
    if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body]);
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(body.length, 2);
    return Buffer.concat([hdr, body]);
  };
  const makeClientWsFrame = (payload: string): Buffer => {
    const body = Buffer.from(payload, 'utf8');
    const mask = Buffer.from([1, 2, 3, 4]);
    const masked = Buffer.alloc(body.length);
    for (let i = 0; i < body.length; i++) masked[i] = body[i]! ^ mask[i % 4]!;
    if (body.length < 126) return Buffer.concat([Buffer.from([0x81, 0x80 | body.length]), mask, masked]);
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 0x80 | 126;
    hdr.writeUInt16BE(body.length, 2);
    return Buffer.concat([hdr, mask, masked]);
  };

  try {
    const transforms = proxy.webSocketTransforms({ url: '/responses', headers: { 'thread-id': 'cap-root' } });
    transforms.inbound.resume();
    transforms.outbound.resume();

    transforms.inbound.write(makeServerWsFrame(JSON.stringify({
      type: 'response.output_text.delta',
      delta: 'The cluster is at capacity',
    })));
    await new Promise(resolve => setImmediate(resolve));
    expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toBeUndefined();
    expect(pushed).toHaveLength(0);

    transforms.inbound.write(makeServerWsFrame(JSON.stringify({
      type: 'error',
      status: 503,
      error: {
        code: 'server_is_overloaded',
        message: 'Selected model is at capacity. Please try a different model. secret=do-not-leak',
      },
    })));
    await new Promise(resolve => setImmediate(resolve));
    const observedWs = host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root');
    expect(observedWs).toMatchObject({ code: 'server_is_overloaded', status: 503 });
    expect(JSON.stringify(observedWs)).not.toContain('do-not-leak');
    expect(host.getObservedCodexUpstreamCapacity('other-session', 'cap-root')).toBeUndefined();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ threadId: 'cap-root', signal: { code: 'server_is_overloaded', status: 503 } });

    transforms.outbound.write(makeClientWsFrame(JSON.stringify({ type: 'response.create', model: 'gpt-6.2-astra', input: [] })));
    await new Promise(resolve => setImmediate(resolve));
    expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toBeUndefined();

    const startRequest = async (reqId: number) => {
      const requestHeaders = { 'thread-id': 'cap-root' };
      const ctx = { method: 'POST', url: '/v1/responses', reqId };
      await proxy.routingTransform({}, { ...ctx, headers: requestHeaders });
      return { ...ctx, requestHeaders, requestBody: Buffer.from('{}'), upstreamBase: 'https://chatgpt.com/backend-api/codex' };
    };
    const httpObs = proxy.responseObserver({
      ...await startRequest(99),
      status: 503,
      responseHeaders: { 'content-type': 'application/json', 'retry-after': '320' },
    });
    httpObs?.onData?.(Buffer.from(JSON.stringify({ error: { code: 'slow_down', message: 'Selected model is at capacity.' } })));
    httpObs?.onEnd?.();
    expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toMatchObject({
      code: 'slow_down',
      status: 503,
      retryAfterMs: 320_000,
    });
    expect(pushed).toHaveLength(2);

    const compressedSsePayload = gzipSync(Buffer.from(
      `event: response.failed\ndata: ${JSON.stringify({
        type: 'response.failed',
        response: { error: { code: 'server_overloaded', message: 'Server overloaded; retry later.', retry_after_seconds: 365 } },
      })}\n\n`,
      'utf8',
    ));
    mockState.logger.info.mockClear();
    const sseObs = proxy.responseObserver({
      status: 200,
      ...await startRequest(100),
      responseHeaders: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
      requestBody: Buffer.from('{}'),
      upstreamBase: 'https://user:pass@custom.example.com:8443/secret-path?api_key=sk-secret-query',
    });
    sseObs?.onData?.(compressedSsePayload);
    sseObs?.onEnd?.();
    await vi.waitFor(() => {
      expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toMatchObject({
        code: 'server_overloaded',
        retryAfterMs: 365_000,
      });
    });
    expect(pushed).toHaveLength(3);
    const compressedSkipLogs = mockState.logger.info.mock.calls
      .map(args => String(args[0] ?? ''))
      .filter(msg => msg.includes('codex response observer skipped compressed response'));
    expect(compressedSkipLogs).toHaveLength(1);
    expect(compressedSkipLogs[0]).toContain('https://custom.example.com:8443');
    expect(compressedSkipLogs[0]).not.toContain('sk-secret-query');
    expect(compressedSkipLogs[0]).not.toContain('secret-path');
    expect(compressedSkipLogs[0]).not.toContain('user:pass');

    const compressed503Obs = proxy.responseObserver({
      status: 503,
      ...await startRequest(101),
      responseHeaders: { 'content-type': 'application/json', 'content-encoding': 'br', 'retry-after': '310' },
      requestBody: Buffer.from('{}'),
      upstreamBase: 'https://chatgpt.com/backend-api/codex',
    });
    compressed503Obs?.onData?.(brotliCompressSync(Buffer.from(JSON.stringify({
      error: { code: 'server_overloaded', message: 'Server overloaded; retry later.' },
    }), 'utf8')));
    compressed503Obs?.onEnd?.();
    expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toMatchObject({
      code: 'server_overloaded',
      status: 503,
      retryAfterMs: 310_000,
    });
    expect(pushed).toHaveLength(4);

    const stale = await startRequest(100);
    const response = { status: 200, responseHeaders: {
      'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'retry-after': '368',
    } };
    const frame = gzipSync('data: {"type":"error","code":"server_overloaded"}\n\n');
    const pricing = await import('../model-usage-pricing.js');
    const decoder = pricing.createStreamingDecompressor('gzip');
    const closed = once(decoder, 'close');
    const factory = vi.spyOn(pricing, 'createStreamingDecompressor').mockReturnValueOnce(decoder);
    try {
      const prior = proxy.responseObserver({ ...stale, ...response });
      prior?.onData?.(frame.subarray(0, 2));
      const current = await startRequest(100);
      prior?.onData?.(frame.subarray(2));
      prior?.onEnd?.();
      await closed;
      expect(pushed).toHaveLength(4);
      expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toBeUndefined();

      for (const request of [stale, current]) {
        const observer = proxy.responseObserver({ ...request, ...response });
        observer?.onData?.(frame);
        observer?.onEnd?.();
      }
    } finally {
      factory.mockRestore();
      decoder.destroy();
    }
    await vi.waitFor(() => expect(pushed).toHaveLength(5));
    expect(pushed[4]).toEqual({ threadId: 'cap-root', signal: {
      code: 'server_overloaded', retryAfterMs: 368_000, observedAt: expect.any(Number),
    } });


    host.unregister('cap-session');
    expect(host.getObservedCodexUpstreamCapacity('cap-session', 'cap-root')).toBeUndefined();
  } finally {
    unsubscribe();
    await host.disposeCodexProxy();
  }
});

it('observes a compressed 200 SSE capacity error through the listening Codex proxy', async () => {
  const host = await freshCodexProxyHost(true);
  const actual = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>('@cindy/anthropic-compat-proxy');
  let requests = 0;
  const upstream = createServer((_req, res) => {
    requests++;
    const code = requests === 1 ? 'server_overloaded' : 'invalid_model';
    res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'retry-after': '368' });
    res.end(gzipSync(`data: ${JSON.stringify({ type: 'error', code })}\n\n`));
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  mockState.createAnthropicCompatProxy.mockImplementation((opts: Parameters<typeof actual.createAnthropicCompatProxy>[0]) =>
    actual.createAnthropicCompatProxy({
      ...opts, upstream: upstreamUrl, resolveOutboundProxy: () => null,
      routingTransform: async (body, ctx) => ({ ...await opts.routingTransform?.(body, ctx), upstreamOverride: upstreamUrl }),
    }));
  try {
    await host.ensureCodexProxyReady();
    host.registerComposed('session-14917', 'thread-14917', '');
    for (const code of ['server_overloaded', 'invalid_model']) {
      const result = await fetch(host.getCodexProxyEndpoint() + '/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-14917' },
        body: JSON.stringify({ model: 'test', input: [] }),
      });
      expect(result.status).toBe(200);
      expect(await result.text()).toContain(code);
      if (code === 'server_overloaded') {
        await vi.waitFor(() => expect(host.getObservedCodexUpstreamCapacity('session-14917', 'thread-14917'))
          .toMatchObject({ code: 'server_overloaded', retryAfterMs: 368_000 }));
      }
    }
    expect(requests).toBe(2);
    expect(host.getObservedCodexUpstreamCapacity('session-14917', 'thread-14917')).toBeUndefined();
  } finally {
    host.unregister('session-14917');
    await host.disposeCodexProxy();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    mockState.realStripTransforms = false;
  }
});

it('unregister drops upstream capacity listeners even when no unsubscribe was called', async () => {
  const host = await freshCodexProxyHost();
  const received: unknown[] = [];
  mockState.createAnthropicCompatProxy.mockResolvedValueOnce({ url: 'http://127.0.0.1:43219', dispose: vi.fn() });
  await host.ensureCodexProxyReady();
  const proxy = mockState.createAnthropicCompatProxy.mock.calls[0]![0];
  try {
    host.registerComposed('cap-unregister-session', 'cap-unregister-thread', '');
    host.subscribeCodexUpstreamCapacity('cap-unregister-session', (event) => {
      received.push(event);
    });
    host.unregister('cap-unregister-session');
    host.registerComposed('cap-unregister-session', 'cap-unregister-thread', '');
    const ctx = { method: 'POST', url: '/v1/responses', reqId: 777, headers: { 'thread-id': 'cap-unregister-thread' } };
    await proxy.routingTransform({}, ctx);
    const obs = proxy.responseObserver({
      ...ctx,
      status: 503,
      requestHeaders: ctx.headers,
      requestBody: Buffer.from('{}'),
      responseHeaders: { 'content-type': 'application/json' },
      upstreamBase: 'https://chatgpt.com/backend-api/codex',
    });
    obs?.onData?.(Buffer.from(JSON.stringify({ error: { code: 'server_overloaded', message: 'Server overloaded' } })));
    obs?.onEnd?.();
    expect(received).toHaveLength(0);
  } finally {
    host.unregister('cap-unregister-session');
    await host.disposeCodexProxy();
  }
});

const bridgeNet = vi.hoisted(() => ({ fetch: undefined as typeof fetch | undefined }));
vi.mock('../outbound-fetch.desktop.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../outbound-fetch.desktop.js')>();
  return {
    ...actual,
    outboundFetch: (...args: Parameters<typeof actual.outboundFetch>) => (bridgeNet.fetch ?? actual.outboundFetch)(...args),
  };
});

describe('Codex bridge Zhipu 1113 quota notice', () => {
  const zhipu = 'https://open.bigmodel.cn/api';
  const relay = 'https://relay.example/api';
  const rows = ['native', 'chat', 'anthropic'].flatMap((path): [string, string, string, 'QUOTA_EXCEEDED' | 'RATE_LIMITED'][] => [
    [path, zhipu, `${zhipu}/private-marker`, 'QUOTA_EXCEEDED'],
    [path, zhipu, '', 'QUOTA_EXCEEDED'],
    [path, relay, '', 'RATE_LIMITED'],
    [path, 'https://api.z.ai/api', '', 'RATE_LIMITED'],
    [path, 'https://open.bigmodel.cn.example.org/api', '', 'RATE_LIMITED'],
    [path, zhipu, `${relay}/private-marker`, 'RATE_LIMITED'],
  ]);

  afterEach(async () => {
    bridgeNet.fetch = undefined;
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setProviderUpstreamErrorBroadcaster } = await import('../provider-upstream-error-observer.js');
    setCustomProviders([]);
    setProviderUpstreamErrorBroadcaster(() => {});
  });

  it.each(rows.map((row, index) => [...row, index] as const))('%s via %s answered by %s reports %s', async (path, baseUrl, finalUrl, expected, index) => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const { setProviderUpstreamErrorBroadcaster } = await import('../provider-upstream-error-observer.js');
    const id = `bridge-quota-${index}`;
    setCustomProviders([buildUserProvider({ id, name: 'Zhipu GLM', runtimes: { codex: {
      baseUrl: String(baseUrl),
      wireProtocol: path === 'anthropic' ? 'anthropic-messages' : 'openai-chat',
      ...(path === 'chat' ? { requestPath: '/chat/completions' } : {}),
      models: [{ id: 'fixture-model', name: 'Fixture', ...(path === 'native' ? { api: 'openai-completions' as const } : {}) }],
    } } })]);
    setCustomProviderKeyReader(() => 'fixture');
    host.registerComposed(`session-${id}`, `thread-${id}`, 'PRODUCT_PROMPT');
    setSessionProvider(`session-${id}`, id);
    host.setCodexProxyAuthInjection('env-key');
    const events: unknown[] = [];
    setProviderUpstreamErrorBroadcaster(event => events.push(event));
    const upstreamFetch = vi.fn(async () => {
      const response = new Response('{"error":{"code":"1113","message":"fixture"}}', { status: 429 });
      if (finalUrl) Object.defineProperty(response, 'url', { value: finalUrl });
      return response;
    });
    bridgeNet.fetch = upstreamFetch;
    if (path === 'chat') {
      const actual = await vi.importActual<typeof import('@cindy/responses-chat-bridge')>('@cindy/responses-chat-bridge');
      mockState.createResponsesChatHandler.mockImplementationOnce(actual.createResponsesChatHandler as never);
    }
    if (path === 'anthropic') {
      const actual = await vi.importActual<typeof import('@cindy/responses-anthropic-bridge')>('@cindy/responses-anthropic-bridge');
      mockState.createResponsesAnthropicHandler.mockImplementationOnce(actual.createResponsesAnthropicHandler as never);
    }
    mockState.createPiProviderFetch.mockClear();
    try {
      const body = { model: 'fixture-model', input: [{ role: 'user', content: 'hello' }], stream: true };
      const ctx = { reqId: 1, method: 'POST', url: '/responses', headers: { 'thread-id': `thread-${id}` } };
      const decision = await Promise.resolve(host.createModelRoutingTransform()(body, ctx));
      const res = {
        headersSent: false, writableEnded: false, destroyed: false,
        writeHead() { return this; }, setHeader() {}, write: () => true, end() {},
        once() { return this; }, on() { return this; }, off() { return this; }, removeListener() { return this; },
      };
      await decision!.localHandler!({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: res as never });
      if (path === 'native') {
        const [options] = mockState.createPiProviderFetch.mock.calls[0] as unknown as [{ fetchImpl: typeof fetch }];
        const response = await options.fetchImpl(`${String(baseUrl)}/chat/completions`, {});
        expect(response.status).toBe(429);
      } else {
        expect(mockState.createPiProviderFetch).not.toHaveBeenCalled();
      }
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ code: expected, retryable: expected === 'RATE_LIMITED', status: 429 });
      expect(events[0]).not.toHaveProperty('upstreamUrl');
      expect(JSON.stringify(events)).not.toContain('private-marker');
      expect(JSON.stringify(Object.values(mockState.logger).map(fn => fn.mock.calls))).not.toContain('private-marker');
    } finally {
      host.unregister(`session-${id}`);
      clearSessionProvider(`session-${id}`);
    }
  });
});

describe('custom Codex provider explicit header overrides end-to-end forwarding', () => {
  afterEach(async () => {
    bridgeNet.fetch = undefined;
    const { setCustomProviders } = await import('../active-catalog.js');
    setCustomProviders([]);
  });

  it('forwards explicit mixed-case Codex headers without duplicate wire headers while stripping unconfigured and empty Codex account headers', async () => {
    const received: Array<{
      path: string;
      headers: Record<string, string | string[] | undefined>;
      rawHeaders: string[];
    }> = [];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers, rawHeaders: [...req.rawHeaders] });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_1', output: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    const host = await freshCodexProxyHost();
    const actualProxy = await vi.importActual<typeof import('@cindy/anthropic-compat-proxy')>(
      '@cindy/anthropic-compat-proxy',
    );
    mockState.createAnthropicCompatProxy.mockImplementation(actualProxy.createAnthropicCompatProxy);
    const { BUNDLED_CATALOG, buildUserProvider } = await import('@cindy/model-providers');
    const { setActiveCatalog } = await import('../active-catalog.js');
    const { deriveCodexCustomProviderRoutes } = await import('../codex-custom-provider-route.js');
    const { setCustomProviderHeaderReader, setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const configuredId = 'custom-codex-headers-on';
    const emptyHeaderId = 'custom-codex-headers-empty';
    const configuredHeaders = {
      Originator: 'codex_cli_rs',
      'User-Agent': 'codex_cli_rs/0.118.0',
      'OpenAI-Beta': 'responses=custom',
    };
    const emptyHeaders = {
      Originator: '   ',
    };
    const configuredProvider = buildUserProvider({
      id: configuredId,
      name: 'Custom Relay',
      runtimes: {
        codex: {
          baseUrl: upstreamBase,
          wireProtocol: 'openai-responses',
          supportsImageGeneration: true,
          headers: configuredHeaders,
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        },
      },
    });
    const emptyProvider = buildUserProvider({
      id: emptyHeaderId,
      name: 'Empty Originator Relay',
      runtimes: {
        codex: {
          baseUrl: upstreamBase,
          wireProtocol: 'openai-responses',
          headers: emptyHeaders,
          models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        },
      },
    });
    const catalog = {
      ...BUNDLED_CATALOG,
      providers: [...BUNDLED_CATALOG.providers, configuredProvider, emptyProvider],
    };
    setActiveCatalog(catalog);
    setCustomProviderKeyReader((id) => `key-${id}`);
    setCustomProviderHeaderReader((id, agent) => {
      if (agent !== 'codex') return null;
      if (id === configuredId) return configuredHeaders;
      if (id === emptyHeaderId) return emptyHeaders;
      return null;
    });
    const routes = deriveCodexCustomProviderRoutes(catalog);
    const configuredRoute = routes.find((r) => r.providerId === configuredId)!;
    host.setCodexAppliedCustomProviderRoutes(routes);
    host.registerComposed('session-custom-hdr-on', 'thread-custom-hdr-on', 'PROMPT');
    host.registerComposed('session-custom-hdr-empty', 'thread-custom-hdr-empty', 'PROMPT');
    setSessionProvider('session-custom-hdr-on', configuredId);
    setSessionProvider('session-custom-hdr-empty', emptyHeaderId);
    host.setCodexProxyAuthInjection('env-key');
    const rawHeaderNames = (raw: string[], target: string): string[] => {
      const matched: string[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        if (raw[i]!.toLowerCase() === target) matched.push(`${raw[i]}:${raw[i + 1]}`);
      }
      return matched;
    };
    try {
      await host.ensureCodexProxyReady();
      const endpoint = host.getCodexProxyEndpoint();
      const inboundHeaders = {
        'content-type': 'application/json',
        originator: 'cindy',
        'user-agent': 'cindy/0.1.200',
        'openai-beta': 'responses=inbound',
        'chatgpt-account-id': 'inbound-account-must-strip',
        session_id: 'inbound-session-must-strip',
      };

      const res1 = await fetch(`${endpoint}/responses`, {
        method: 'POST',
        headers: { ...inboundHeaders, 'thread-id': 'thread-custom-hdr-on' },
        body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
      });
      expect(res1.status).toBe(200);
      await res1.text();
      const req1 = received.at(-1)!;
      expect(req1.headers.authorization).toBe(`Bearer key-${configuredId}`);
      expect(rawHeaderNames(req1.rawHeaders, 'originator')).toEqual(['Originator:codex_cli_rs']);
      expect(rawHeaderNames(req1.rawHeaders, 'user-agent')).toEqual(['User-Agent:codex_cli_rs/0.118.0']);
      expect(rawHeaderNames(req1.rawHeaders, 'openai-beta')).toEqual(['OpenAI-Beta:responses=custom']);
      expect(req1.headers).not.toHaveProperty('chatgpt-account-id');
      expect(req1.headers).not.toHaveProperty('session_id');

      const res2 = await fetch(`${endpoint}/_cindy/custom-provider/${configuredRoute.routeId}/responses`, {
        method: 'POST',
        headers: inboundHeaders,
        body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
      });
      expect(res2.status).toBe(200);
      await res2.text();
      const req2 = received.at(-1)!;
      expect(req2.headers.authorization).toBe(`Bearer key-${configuredId}`);
      expect(rawHeaderNames(req2.rawHeaders, 'originator')).toEqual(['Originator:codex_cli_rs']);
      expect(rawHeaderNames(req2.rawHeaders, 'user-agent')).toEqual(['User-Agent:codex_cli_rs/0.118.0']);
      expect(rawHeaderNames(req2.rawHeaders, 'openai-beta')).toEqual(['OpenAI-Beta:responses=custom']);
      expect(req2.headers).not.toHaveProperty('chatgpt-account-id');
      expect(req2.headers).not.toHaveProperty('session_id');

      const res3 = await fetch(`${endpoint}/responses`, {
        method: 'POST',
        headers: { ...inboundHeaders, 'thread-id': 'thread-custom-hdr-empty' },
        body: JSON.stringify({ model: 'gpt-5.4', input: [] }),
      });
      expect(res3.status).toBe(200);
      await res3.text();
      const req3 = received.at(-1)!;
      expect(req3.headers.authorization).toBe(`Bearer key-${emptyHeaderId}`);
      expect(req3.headers).not.toHaveProperty('originator');
      expect(req3.headers).not.toHaveProperty('openai-beta');
      expect(req3.headers).not.toHaveProperty('chatgpt-account-id');
      expect(req3.headers).not.toHaveProperty('session_id');
    } finally {
      host.unregister('session-custom-hdr-on');
      host.unregister('session-custom-hdr-empty');
      clearSessionProvider('session-custom-hdr-on');
      clearSessionProvider('session-custom-hdr-empty');
      setCustomProviderHeaderReader(() => null);
      setCustomProviderKeyReader(() => null);
      setActiveCatalog(BUNDLED_CATALOG);
      host.setCodexAppliedCustomProviderRoutes([]);
      await host.disposeCodexProxy();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('forwards explicit custom Codex headers on the local openai-chat bridge without stripping originator', async () => {
    const host = await freshCodexProxyHost();
    const { buildUserProvider } = await import('@cindy/model-providers');
    const { setCustomProviders } = await import('../active-catalog.js');
    const { setCustomProviderKeyReader } = await import('../provider-route.js');
    const { setSessionProvider, clearSessionProvider } = await import('../session-provider-store.js');
    const id = 'custom-codex-chat-bridge-headers';
    setCustomProviders([buildUserProvider({
      id,
      name: 'Custom Chat Bridge',
      runtimes: {
        codex: {
          baseUrl: 'https://chat-relay.example.invalid/v1',
          wireProtocol: 'openai-chat',
          requestPath: '/chat/completions',
          headers: {
            Originator: 'codex_cli_rs',
            'User-Agent': 'codex_cli_rs/0.118.0',
            'OpenAI-Beta': '   ',
          },
          models: [{ id: 'bridge-model', name: 'Bridge Model' }],
        },
      },
    })]);
    setCustomProviderKeyReader(() => 'key-bridge');
    host.registerComposed(`session-${id}`, `thread-${id}`, 'PROMPT');
    setSessionProvider(`session-${id}`, id);
    host.setCodexProxyAuthInjection('env-key');
    const capturedHeaders: Array<Record<string, string>> = [];
    const upstreamFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });
    bridgeNet.fetch = upstreamFetch;
    const actual = await vi.importActual<typeof import('@cindy/responses-chat-bridge')>('@cindy/responses-chat-bridge');
    mockState.createResponsesChatHandler.mockImplementationOnce(actual.createResponsesChatHandler as never);
    try {
      const body = { model: 'bridge-model', input: [{ role: 'user', content: 'hi' }], stream: true };
      const ctx = {
        reqId: 1,
        method: 'POST',
        url: '/responses',
        headers: {
          'thread-id': `thread-${id}`,
          originator: 'cindy',
          'chatgpt-account-id': 'inbound-acct',
        },
      };
      const decision = await Promise.resolve(host.createModelRoutingTransform()(body, ctx));
      const res = {
        headersSent: false, writableEnded: false, destroyed: false,
        writeHead() { return this; }, setHeader() {}, write: () => true, end() {},
        once() { return this; }, on() { return this; }, off() { return this; }, removeListener() { return this; },
      };
      await decision!.localHandler!({ rawBody: Buffer.from(JSON.stringify(body)), parsedBody: body, ctx, res: res as never });
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      const sent = capturedHeaders[0]!;
      expect(sent.Originator).toBe('codex_cli_rs');
      expect(sent['User-Agent']).toBe('codex_cli_rs/0.118.0');
      expect(sent.authorization).toBe('Bearer key-bridge');
      expect(Object.keys(sent).map((k) => k.toLowerCase())).not.toContain('openai-beta');
      expect(Object.keys(sent).map((k) => k.toLowerCase())).not.toContain('chatgpt-account-id');
    } finally {
      host.unregister(`session-${id}`);
      clearSessionProvider(`session-${id}`);
      setCustomProviderKeyReader(() => null);
    }
  });
});
