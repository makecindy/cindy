import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider, providerPresetOAuth } from '@cindy/model-providers';

const capturedProxyOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>()),
  createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
    capturedProxyOptions.push(options);
    return { url: 'http://127.0.0.1:1', dispose: async () => {} };
  }),
}));

const utilityForkMock = vi.hoisted(() => vi.fn(() => ({
  pid: 4242,
  postMessage: vi.fn(),
  kill: vi.fn(() => true),
  on: vi.fn(),
})));
vi.mock('electron', () => ({
  utilityProcess: { fork: utilityForkMock },
}));

import { createAnthropicCompatProxyHost, type AnthropicCompatProxyHostPorts } from '../anthropicCompatProxyHostCore.js';
import { forkCopilotH2KeepaliveProcess } from '../copilotH2KeepaliveWorker.desktop.js';
import { setCustomProviders } from '../active-catalog.js';
import {
  setCustomProviderKeyReader,
  setOAuthTokenReader,
  setPendingCredentialSwitchReader,
  setProviderOAuthTokenReader,
} from '../provider-route.js';
import { clearSessionProvider, setSessionProvider } from '../session-provider-store.js';
import { registerPiProxySession, resetPiProxySessionsForTest } from '../pi-proxy-session-auth.js';
import { bindPoolExecutionRoute } from '../../subscription-accounts/session.js';

const BUSINESS_TOKEN = 'tid=test;proxy-ep=proxy.business.githubcopilot.com;exp=9999999999';
const INDIVIDUAL_TOKEN = 'tid=test;proxy-ep=proxy.individual.githubcopilot.com;exp=9999999999';

function createHostPorts(enabled: boolean): AnthropicCompatProxyHostPorts {
  return {
    createRequestSizeController: () => ({ control: async () => null }),
    createAttachmentRecovery: () => null,
    outboundFetch: async () => new Response(null),
    isOpenAiSubscriptionProviderId: () => false,
    createPiWebSocketRequestPreparer: () => async () => null,
    resolvePiWebSocketUpstream: () => null,
    piWebSocketTransforms: () => [],
    isClaudeSubscriptionProviderId: () => false,
    isXaiSubscriptionProviderId: () => false,
    getPiNativeSubscriptionHandler: () => async () => {},
    getResponsesBridgeHandler: () => null,
    subscriptionRequestAllowsFast: () => false,
    withSubscriptionFastRequestPolicy: (decision: unknown) => decision,
    resolveDesktopOutboundProxy: async () => null,
    claudeUpstreamEndpoint: () => 'https://gateway.example.com',
    readSilentEncryptedRetrySettings: () => ({ enabled: false }),
    forkCopilotH2KeepaliveWorker: () => { throw new Error('unexpected worker fork in routing test'); },
    isCopilotH2KeepaliveEnabled: () => enabled,
  } as unknown as AnthropicCompatProxyHostPorts;
}

function registerCopilotProviders(): void {
  const copilotAuth = { method: 'oauth' as const, oauth: providerPresetOAuth('github-copilot')! };
  setCustomProviders([
    buildUserProvider({
      id: 'copilot-ind-rewrite',
      name: 'Copilot Individual Rewritten',
      auth: copilotAuth,
      runtimes: {
        pi: {
          baseUrl: 'https://api.individual.githubcopilot.com',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
        'claude-code': {
          baseUrl: 'https://api.business.githubcopilot.com',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'anthropic-messages',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      },
    }),
    buildUserProvider({
      id: 'copilot-business-direct',
      name: 'Copilot Business Direct',
      auth: copilotAuth,
      runtimes: {
        pi: {
          baseUrl: 'https://api.business.githubcopilot.com',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      },
    }),
    buildUserProvider({
      id: 'copilot-business-custom-base',
      name: 'Copilot Business Custom Base',
      auth: copilotAuth,
      runtimes: {
        pi: {
          baseUrl: 'https://api.business.githubcopilot.com/custom',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      },
    }),
    buildUserProvider({
      id: 'copilot-spoof-host',
      name: 'Copilot Spoof Host',
      auth: copilotAuth,
      runtimes: {
        pi: {
          baseUrl: 'https://api.business.githubcopilot.com.evil.test',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-chat',
          models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
      },
    }),
    buildUserProvider({
      id: 'copilot-business-custom-path',
      name: 'Copilot Business Custom Path',
      auth: copilotAuth,
      runtimes: {
        pi: {
          baseUrl: 'https://api.business.githubcopilot.com',
          catalogPresetId: 'github-copilot',
          wireProtocol: 'openai-chat',
          models: [{
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            route: {
              baseUrl: 'https://api.business.githubcopilot.com',
              wireProtocol: 'openai-chat',
              requestPath: '/custom/chat/completions',
            },
          }],
        },
      },
    }),
  ]);
}

describe('Copilot Business H2 keepalive routing scope and desktop worker env', () => {
  let unbindPool: (() => void) | null = null;

  beforeEach(() => {
    capturedProxyOptions.length = 0;
    utilityForkMock.mockClear();
    resetPiProxySessionsForTest();
    setPendingCredentialSwitchReader(() => undefined);
    setCustomProviderKeyReader(() => null);
    setOAuthTokenReader(async () => BUSINESS_TOKEN);
    setProviderOAuthTokenReader(async () => BUSINESS_TOKEN);
    registerCopilotProviders();
  });

  afterEach(() => {
    unbindPool?.();
    unbindPool = null;
    resetPiProxySessionsForTest();
    clearSessionProvider('pi-sess-1');
    clearSessionProvider('pi-pool-sess');
    clearSessionProvider('cc-sess-1');
    setCustomProviders([]);
    setProviderOAuthTokenReader(() => null);
    vi.restoreAllMocks();
  });

  it('keeps proxy options and routing untouched when feature switch is off (default)', async () => {
    const host = createAnthropicCompatProxyHost(createHostPorts(false));
    await host.ensureAnthropicCompatProxyReady();
    expect('h2Keepalive' in capturedProxyOptions[0]!).toBe(false);

    setSessionProvider('pi-sess-1', 'copilot-business-direct');
    registerPiProxySession('pi-sess-1', 'pi-tok-1', () => 'copilot-business-direct');
    const route = host.createModelRoutingTransform();
    const decision = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 1,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-sess-1',
          'x-cindy-pi-session-token': 'pi-tok-1',
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        },
      },
    );
    expect(decision?.upstreamOverride).toBe('https://api.business.githubcopilot.com');
    expect(decision?.upstreamH2Keepalive).toBeUndefined();
  });

  it('enables H2 keepalive across proxy-ep rewritten, direct Business, pooled Pi, and Pi subagent routes while preserving headerDelete and dispatchGenerationValid', async () => {
    const host = createAnthropicCompatProxyHost(createHostPorts(true));
    await host.ensureAnthropicCompatProxyReady();
    expect(capturedProxyOptions[0]!.h2Keepalive).toBeDefined();
    const route = host.createModelRoutingTransform();

    setSessionProvider('pi-sess-1', 'copilot-ind-rewrite');
    registerPiProxySession('pi-sess-1', 'pi-tok-rewrite', () => 'copilot-ind-rewrite');
    const rewritten = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 1,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-sess-1',
          'x-cindy-pi-session-token': 'pi-tok-rewrite',
          'x-cindy-pi-provider-id': 'copilot-ind-rewrite',
        },
      },
    );
    expect(rewritten?.upstreamOverride).toBe('https://api.business.githubcopilot.com');
    expect(rewritten?.upstreamH2Keepalive).toBe(true);
    expect(rewritten?.headerDelete).toEqual(expect.arrayContaining([
      'x-cindy-pi-session-id',
      'x-cindy-pi-session-token',
      'x-cindy-pi-provider-id',
    ]));

    setSessionProvider('pi-sess-1', 'copilot-business-direct');
    registerPiProxySession('pi-sess-1', 'pi-tok-direct', () => 'copilot-business-direct');
    const direct = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 2,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-sess-1',
          'x-cindy-pi-session-token': 'pi-tok-direct',
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        },
      },
    );
    expect(direct?.upstreamH2Keepalive).toBe(true);

    registerPiProxySession('pi-sess-1', 'pi-tok-sub', () => 'copilot-business-direct', { scope: 'subagent-route' });
    const subagent = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 3,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-sess-1',
          'x-cindy-pi-session-token': 'pi-tok-sub',
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        },
      },
    );
    expect(subagent?.upstreamH2Keepalive).toBe(true);
    expect(subagent?.headerDelete).toContain('x-cindy-pi-session-token');

    setSessionProvider('pi-pool-sess', 'pool-logical-provider');
    let poolValid = true;
    unbindPool = bindPoolExecutionRoute('pi-pool-sess', {
      providerId: 'pool-logical-provider',
      connectionId: 'copilot-business-direct',
      logicalModel: 'gemini-4-neon',
      assertCurrent: () => { if (!poolValid) throw new Error('revoked'); },
      captureTurnRejection: () => {},
    } as never);
    registerPiProxySession('pi-pool-sess', 'pi-tok-pool', () => 'copilot-business-direct');
    const pooled = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 4,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-pool-sess',
          'x-cindy-pi-session-token': 'pi-tok-pool',
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        },
      },
    );
    expect(pooled?.upstreamOverride).toBe('https://api.business.githubcopilot.com');
    expect(pooled?.upstreamH2Keepalive).toBe(true);
    expect(pooled?.headerDelete).toContain('x-cindy-pi-session-token');
    expect(pooled?.dispatchGenerationValid?.()).toBe(true);
    poolValid = false;
    expect(pooled?.dispatchGenerationValid?.()).toBe(false);
  });

  it('excludes non-Pi engines, non-Business hosts, custom basePaths/pathOverrides, and non-strict paths', async () => {
    const host = createAnthropicCompatProxyHost(createHostPorts(true));
    host.setClaudeProxySessionIdResolver((sdkId) => (sdkId === 'sdk-cc-1' ? 'cc-sess-1' : null));
    const route = host.createModelRoutingTransform();

    setSessionProvider('cc-sess-1', 'copilot-ind-rewrite');
    const claudeDecision = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 10,
        method: 'POST',
        url: '/chat/completions',
        headers: { 'x-claude-code-session-id': 'sdk-cc-1' },
      },
    );
    expect(claudeDecision?.upstreamH2Keepalive).toBeUndefined();

    setSessionProvider('pi-sess-1', 'copilot-business-direct');
    registerPiProxySession('pi-sess-1', 'pi-tok-neg', () => 'copilot-business-direct');
    for (const [method, url] of [
      ['POST', '/v1/chat/completions'],
      ['POST', '/chat/completions/'],
      ['POST', '/responses'],
      ['GET', '/chat/completions'],
    ] as const) {
      const decision = await route(
        { model: 'gemini-4-neon', stream: true },
        {
          reqId: 11,
          method,
          url,
          headers: {
            'x-cindy-pi-session-id': 'pi-sess-1',
            'x-cindy-pi-session-token': 'pi-tok-neg',
            'x-cindy-pi-provider-id': 'copilot-business-direct',
          },
        },
      );
      expect(decision?.upstreamH2Keepalive, `${method} ${url}`).toBeUndefined();
    }

    for (const providerId of ['copilot-business-custom-base', 'copilot-spoof-host', 'copilot-business-custom-path'] as const) {
      setSessionProvider('pi-sess-1', providerId);
      registerPiProxySession('pi-sess-1', `pi-tok-${providerId}`, () => providerId);
      const decision = await route(
        { model: 'gemini-4-neon', stream: true },
        {
          reqId: 12,
          method: 'POST',
          url: '/chat/completions',
          headers: {
            'x-cindy-pi-session-id': 'pi-sess-1',
            'x-cindy-pi-session-token': `pi-tok-${providerId}`,
            'x-cindy-pi-provider-id': providerId,
          },
        },
      );
      expect(decision?.upstreamH2Keepalive, providerId).toBeUndefined();
    }

    setOAuthTokenReader(async () => INDIVIDUAL_TOKEN);
    setProviderOAuthTokenReader(async () => INDIVIDUAL_TOKEN);
    setSessionProvider('pi-sess-1', 'copilot-ind-rewrite');
    registerPiProxySession('pi-sess-1', 'pi-tok-ind', () => 'copilot-ind-rewrite');
    const individualDecision = await route(
      { model: 'gemini-4-neon', stream: true },
      {
        reqId: 13,
        method: 'POST',
        url: '/chat/completions',
        headers: {
          'x-cindy-pi-session-id': 'pi-sess-1',
          'x-cindy-pi-session-token': 'pi-tok-ind',
          'x-cindy-pi-provider-id': 'copilot-ind-rewrite',
        },
      },
    );
    expect(individualDecision?.upstreamOverride).toBe('https://api.individual.githubcopilot.com');
    expect(individualDecision?.upstreamH2Keepalive).toBeUndefined();
  });

  it('spawns Desktop H2 keepalive worker via utilityProcess.fork with sanitized env and no RunAsNode', () => {
    const prevSecret = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'ghp_must_not_leak_to_worker';
    try {
      forkCopilotH2KeepaliveProcess();
      expect(utilityForkMock).toHaveBeenCalledTimes(1);
      const [entryPath, argv, options] = utilityForkMock.mock.calls[0] as unknown as [
        string,
        string[],
        { serviceName: string; env: Record<string, string>; stdio: string },
      ];
      expect(entryPath.endsWith('copilotH2KeepaliveProcess.js')).toBe(true);
      expect(argv).toEqual([]);
      expect(options.serviceName).toBe('cindy-copilot-h2-keepalive');
      expect(options.stdio).toBe('ignore');
      expect(options.env.GH_TOKEN).toBeUndefined();
      expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    } finally {
      if (prevSecret === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevSecret;
    }
  });
});
