import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import http2 from 'node:http2';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, providerPresetOAuth } from '@cindy/model-providers';
import { createH2KeepaliveWorkerController } from '@cindy/anthropic-compat-proxy/h2-keepalive-worker';

const capturedProxyOptions = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const realCreateAnthropicCompatProxy = vi.hoisted(() => ({
  fn: null as null | typeof import('@cindy/anthropic-compat-proxy').createAnthropicCompatProxy,
}));
vi.mock('@cindy/anthropic-compat-proxy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/anthropic-compat-proxy')>();
  realCreateAnthropicCompatProxy.fn = actual.createAnthropicCompatProxy;
  return {
    ...actual,
    createAnthropicCompatProxy: vi.fn(async (options: Record<string, unknown>) => {
      capturedProxyOptions.push(options);
      return { url: 'http://127.0.0.1:1', dispose: async () => {} };
    }),
  };
});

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
  beginProviderRouteMutation,
  setCustomProviderKeyReader,
  setOAuthTokenReader,
  setPendingCredentialSwitchReader,
  setProviderOAuthTokenReader,
} from '../provider-route.js';
import {
  registerGuestProviderRoute,
  resetGuestProviderRoutesForTest,
} from '../guest-provider-route-store.js';
import { clearSessionProvider, setSessionProvider } from '../session-provider-store.js';
import { configureSessionModelInterfaceStorage } from '../session-model-interface.js';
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

function createSelfSignedCopilotCert(): { key: string; cert: string } {
  const derLen = (n: number): Buffer => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
  const derTag = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  const derSeq = (...items: Buffer[]): Buffer => derTag(0x30, Buffer.concat(items));
  const derSet = (...items: Buffer[]): Buffer => derTag(0x31, Buffer.concat(items));
  const derInt = (buf: Buffer): Buffer => derTag(0x02, (buf[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const derBitStr = (buf: Buffer): Buffer => derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
  const derOctStr = (buf: Buffer): Buffer => derTag(0x04, buf);
  const derOid = (bytes: number[]): Buffer => derTag(0x06, Buffer.from(bytes));
  const derUtc = (s: string): Buffer => derTag(0x17, Buffer.from(s, 'ascii'));
  const derUtf8 = (s: string): Buffer => derTag(0x0c, Buffer.from(s, 'utf8'));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sha256RsaAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const cn = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derUtf8('api.business.githubcopilot.com'))));
  const san = derSeq(
    derTag(0x82, Buffer.from('api.business.githubcopilot.com', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  );
  const exts = derTag(0xa3, derSeq(
    derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctStr(derSeq(Buffer.from([0x01, 0x01, 0xff])))),
    derSeq(derOid([0x55, 0x1d, 0x11]), derOctStr(san)),
  ));
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x01])),
    sha256RsaAlg,
    cn,
    derSeq(derUtc('250101000000Z'), derUtc('350101000000Z')),
    cn,
    spki,
    exts,
  );
  const sig = createSign('RSA-SHA256').update(tbs).sign(privateKey);
  const certDer = derSeq(tbs, sha256RsaAlg, derBitStr(sig));
  const certLines = certDer.toString('base64').match(/.{1,64}/g) ?? [];
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certLines.join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

describe('Copilot Business H2 keepalive routing scope and desktop worker env', () => {
  let unbindPool: (() => void) | null = null;

  beforeEach(() => {
    capturedProxyOptions.length = 0;
    utilityForkMock.mockClear();
    resetGuestProviderRoutesForTest();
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
    resetGuestProviderRoutesForTest();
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

  it('blocks normal and subagent Pi requests across H2 and H1 fallback when Pi session is revoked or re-registered during ALPN', async () => {
    const generated = createSelfSignedCopilotCert();

    let originPosts = 0;
    const h2Origin = http2.createSecureServer({ key: generated.key, cert: generated.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (_req, res) => {
      originPosts += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    const h2Port = await new Promise<number>((resolve) => {
      h2Origin.listen(0, '127.0.0.1', () => {
        const addr = h2Origin.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const h1Origin = tls.createServer({
      key: generated.key,
      cert: generated.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\r\n\r\n')) return;
        originPosts += 1;
        const sse = 'data: [DONE]\n\n';
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`);
      });
    });
    const h1Port = await new Promise<number>((resolve) => {
      h1Origin.listen(0, '127.0.0.1', () => {
        const addr = h1Origin.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    let redirectPort = h2Port;
    let onConnectHook: (() => void) | null = null;
    const connectProxy = createHttpServer((_req, res) => { res.writeHead(405); res.end(); });
    connectProxy.on('connect', (_req, clientSocket, head) => {
      onConnectHook?.();
      const upstreamSocket = netConnect({ host: '127.0.0.1', port: redirectPort });
      upstreamSocket.once('connect', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });
    const proxyPort = await new Promise<number>((resolve) => {
      connectProxy.listen(0, '127.0.0.1', () => {
        const addr = connectProxy.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const host = createAnthropicCompatProxyHost(createHostPorts(true));
    const routingTransform = host.createModelRoutingTransform();
    const createRealProxy = realCreateAnthropicCompatProxy.fn!;
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    const realProxy = await createRealProxy({
      upstream: 'https://gateway.example.com',
      transformRequest: [],
      resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
      routingTransform,
      h2Keepalive: {
        tlsCaPemForTest: generated.cert,
        forkWorker: () => {
          let workerHandler: ((msg: unknown) => void) | null = null;
          let parentHandler: ((msg: unknown) => void) | null = null;
          const controller = createH2KeepaliveWorkerController(
            {
              onMessage(handler) { workerHandler = handler; },
              postMessage(msg) { parentHandler?.(structuredClone(msg)); },
            },
            { parentWatchdogMs: 0 },
          );
          return {
            postMessage(msg) { queueMicrotask(() => workerHandler?.(structuredClone(msg))); },
            kill() { controller.shutdown(); return true; },
            on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
              if (event === 'message') parentHandler = listener as (m: unknown) => void;
            },
          };
        },
      },
    });

    const postToProxy = (headers: Record<string, string>, extraBody: Record<string, unknown> = {}) => new Promise<number>((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ model: 'gemini-4-neon', stream: true, ...extraBody }), 'utf8');
      const u = new URL('/chat/completions', realProxy.url);
      const req = httpRequest({
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          ...headers,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(payload);
    });

    try {
      const cases = [
        { routeKind: 'normal' as const, alpn: 'h2' as const, action: 'unregister' as const },
        { routeKind: 'normal' as const, alpn: 'h2' as const, action: 'reregister_same_token' as const },
        { routeKind: 'normal' as const, alpn: 'h2' as const, action: 'reregister_new_token' as const },
        { routeKind: 'normal' as const, alpn: 'h1' as const, action: 'unregister' as const },
        { routeKind: 'normal' as const, alpn: 'h1' as const, action: 'reregister_same_token' as const },
        { routeKind: 'subagent' as const, alpn: 'h2' as const, action: 'unregister' as const },
        { routeKind: 'subagent' as const, alpn: 'h2' as const, action: 'reregister_same_token' as const },
        { routeKind: 'subagent' as const, alpn: 'h2' as const, action: 'reregister_new_token' as const },
        { routeKind: 'subagent' as const, alpn: 'h1' as const, action: 'unregister' as const },
        { routeKind: 'subagent' as const, alpn: 'h1' as const, action: 'reregister_same_token' as const },
      ];

      for (const tc of cases) {
        redirectPort = tc.alpn === 'h2' ? h2Port : h1Port;
        const sessionId = `pi-revoke-${tc.routeKind}-${tc.alpn}-${tc.action}`;
        const token = `tok-${sessionId}`;
        if (tc.routeKind === 'normal') {
          setSessionProvider(sessionId, 'copilot-business-direct');
        }
        const unregister = registerPiProxySession(
          sessionId,
          token,
          () => 'copilot-business-direct',
          tc.routeKind === 'subagent' ? { scope: 'subagent-route' } : {},
        );
        const replacedUnregisters: Array<() => void> = [];
        onConnectHook = () => {
          onConnectHook = null;
          if (tc.action === 'unregister') {
            unregister();
          } else if (tc.action === 'reregister_same_token') {
            replacedUnregisters.push(registerPiProxySession(
              sessionId,
              token,
              () => 'copilot-business-direct',
              tc.routeKind === 'subagent' ? { scope: 'subagent-route' } : {},
            ));
          } else {
            unregister();
            replacedUnregisters.push(registerPiProxySession(
              sessionId,
              `${token}-next`,
              () => 'copilot-business-direct',
              tc.routeKind === 'subagent' ? { scope: 'subagent-route' } : {},
            ));
          }
        };
        const status = await postToProxy({
          'x-cindy-pi-session-id': sessionId,
          'x-cindy-pi-session-token': token,
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        });
        expect(status, `${tc.routeKind}/${tc.alpn}/${tc.action}`).toBe(503);
        for (const fn of replacedUnregisters) fn();
        unregister();
        clearSessionProvider(sessionId);
      }

      expect(originPosts).toBe(0);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
      await realProxy.dispose();
      await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
      await new Promise<void>((resolve) => h2Origin.close(() => resolve()));
      await new Promise<void>((resolve) => h1Origin.close(() => resolve()));
    }
  });

  it('revalidates captured guest bindings and provider credential revisions across normal, subagent, pooled, H2, H1 fallback, and 413 recovery routes', async () => {
    const generated = createSelfSignedCopilotCert();

    let originPosts = 0;
    let respond413Once = false;
    const h2Origin = http2.createSecureServer({ key: generated.key, cert: generated.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (req, res) => {
      originPosts += 1;
      req.resume();
      req.on('end', () => {
        if (respond413Once) {
          respond413Once = false;
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'too large' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
      });
    });
    const h2Port = await new Promise<number>((resolve) => {
      h2Origin.listen(0, '127.0.0.1', () => {
        const addr = h2Origin.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const h1Origin = tls.createServer({
      key: generated.key,
      cert: generated.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\r\n\r\n')) return;
        originPosts += 1;
        const sse = 'data: [DONE]\n\n';
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`);
      });
    });
    const h1Port = await new Promise<number>((resolve) => {
      h1Origin.listen(0, '127.0.0.1', () => {
        const addr = h1Origin.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    let redirectPort = h2Port;
    let onPreparedHook: (() => void) | null = null;
    const connectProxy = createHttpServer((_req, res) => { res.writeHead(405); res.end(); });
    connectProxy.on('connect', (_req, clientSocket, head) => {
      const upstreamSocket = netConnect({ host: '127.0.0.1', port: redirectPort });
      upstreamSocket.once('connect', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });
    const proxyPort = await new Promise<number>((resolve) => {
      connectProxy.listen(0, '127.0.0.1', () => {
        const addr = connectProxy.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const host = createAnthropicCompatProxyHost(createHostPorts(true));
    const routingTransform = host.createModelRoutingTransform();
    const createRealProxy = realCreateAnthropicCompatProxy.fn!;
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    let onOversizedRecovery: (() => void) | null = null;
    const realProxy = await createRealProxy({
      upstream: 'https://gateway.example.com',
      transformRequest: [],
      resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
      routingTransform,
      oversizedRequestRecovery: () => async () => {
        onOversizedRecovery?.();
        return Buffer.from(JSON.stringify({ model: 'gemini-4-neon', stream: true }), 'utf8');
      },
      h2Keepalive: {
        tlsCaPemForTest: generated.cert,
        forkWorker: () => {
          let workerHandler: ((msg: unknown) => void) | null = null;
          let parentHandler: ((msg: unknown) => void) | null = null;
          const controller = createH2KeepaliveWorkerController(
            {
              onMessage(handler) { workerHandler = handler; },
              postMessage(msg) {
                if ((msg as { type?: string }).type === 'prepared') {
                  onPreparedHook?.();
                }
                parentHandler?.(structuredClone(msg));
              },
            },
            { parentWatchdogMs: 0 },
          );
          return {
            postMessage(msg) { queueMicrotask(() => workerHandler?.(structuredClone(msg))); },
            kill() { controller.shutdown(); return true; },
            on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
              if (event === 'message') parentHandler = listener as (m: unknown) => void;
            },
          };
        },
      },
    });

    const postToProxy = (headers: Record<string, string>, extraBody: Record<string, unknown> = {}) => new Promise<number>((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ model: 'gemini-4-neon', stream: true, ...extraBody }), 'utf8');
      const u = new URL('/chat/completions', realProxy.url);
      const req = httpRequest({
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          ...headers,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(payload);
    });

    try {
      for (const alpn of ['h2', 'h1'] as const) {
        redirectPort = alpn === 'h2' ? h2Port : h1Port;

        {
          const sid = `guest-normal-${alpn}`;
          const tok = `tok-${sid}`;
          const origGuest = registerGuestProviderRoute(sid, 'copilot-business-direct', () => true);
          const denyingGuests: Array<{ release(): void }> = [];
          const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
          onPreparedHook = () => {
            onPreparedHook = null;
            denyingGuests.push(registerGuestProviderRoute(sid, 'copilot-business-direct', () => false));
          };
          const status = await postToProxy({
            'x-cindy-pi-session-id': sid,
            'x-cindy-pi-session-token': tok,
            'x-cindy-pi-provider-id': 'copilot-business-direct',
          });
          expect(status, `guest normal replace ${alpn}`).toBe(503);
          for (const g of denyingGuests) g.release();
          origGuest.release();
          unreg();
          clearSessionProvider(sid);
        }

        for (const action of ['replace_deny', 'release_only'] as const) {
          const sid = `guest-sub-${action}-${alpn}`;
          const tok = `tok-${sid}`;
          const origGuest = registerGuestProviderRoute(sid, 'copilot-business-direct', () => true);
          const denyingGuests: Array<{ release(): void }> = [];
          const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct', { scope: 'subagent-route' });
          onPreparedHook = () => {
            onPreparedHook = null;
            if (action === 'replace_deny') {
              denyingGuests.push(registerGuestProviderRoute(sid, 'copilot-business-direct', () => false));
            } else {
              origGuest.release();
            }
          };
          const status = await postToProxy({
            'x-cindy-pi-session-id': sid,
            'x-cindy-pi-session-token': tok,
            'x-cindy-pi-provider-id': 'copilot-business-direct',
          });
          expect(status, `guest subagent ${action} ${alpn}`).toBe(503);
          for (const g of denyingGuests) g.release();
          origGuest.release();
          unreg();
          clearSessionProvider(sid);
        }

        for (const mutAction of ['commit_release', 'in_progress'] as const) {
          const sid = `sub-mut-${mutAction}-${alpn}`;
          const tok = `tok-${sid}`;
          const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct', { scope: 'subagent-route' });
          const releaseMutations: Array<() => void> = [];
          onPreparedHook = () => {
            onPreparedHook = null;
            const mut = beginProviderRouteMutation('copilot-business-direct');
            if (mutAction === 'commit_release') {
              mut.commit();
              mut();
            } else {
              releaseMutations.push(mut);
            }
          };
          const status = await postToProxy({
            'x-cindy-pi-session-id': sid,
            'x-cindy-pi-session-token': tok,
            'x-cindy-pi-provider-id': 'copilot-business-direct',
          });
          expect(status, `subagent mutation ${mutAction} ${alpn}`).toBe(503);
          for (const release of releaseMutations) release();
          unreg();
        }

        for (const mutAction of ['commit_release', 'in_progress'] as const) {
          const sid = `pool-mut-${mutAction}-${alpn}`;
          const tok = `tok-${sid}`;
          setSessionProvider(sid, 'pool-logical-provider');
          const unbind = bindPoolExecutionRoute(sid, {
            providerId: 'pool-logical-provider',
            connectionId: 'copilot-business-direct',
            logicalModel: 'gemini-4-neon',
            assertCurrent: () => {},
            captureTurnRejection: () => {},
          } as never);
          const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
          const releaseMutations: Array<() => void> = [];
          onPreparedHook = () => {
            onPreparedHook = null;
            const mut = beginProviderRouteMutation('copilot-business-direct');
            if (mutAction === 'commit_release') {
              mut.commit();
              mut();
            } else {
              releaseMutations.push(mut);
            }
          };
          const status = await postToProxy({
            'x-cindy-pi-session-id': sid,
            'x-cindy-pi-session-token': tok,
            'x-cindy-pi-provider-id': 'copilot-business-direct',
          });
          expect(status, `pooled mutation ${mutAction} ${alpn}`).toBe(503);
          for (const release of releaseMutations) release();
          unbind();
          unreg();
          clearSessionProvider(sid);
        }
      }

      expect(originPosts).toBe(0);

      redirectPort = h2Port;
      respond413Once = true;
      const sidRetry = 'sub-retry-mut';
      const tokRetry = 'tok-sub-retry-mut';
      const unregRetry = registerPiProxySession(sidRetry, tokRetry, () => 'copilot-business-direct', { scope: 'subagent-route' });
      onOversizedRecovery = () => {
        onOversizedRecovery = null;
        const mut = beginProviderRouteMutation('copilot-business-direct');
        mut.commit();
        mut();
      };
      const retryStatus = await postToProxy({
        'x-cindy-pi-session-id': sidRetry,
        'x-cindy-pi-session-token': tokRetry,
        'x-cindy-pi-provider-id': 'copilot-business-direct',
      }, { pad: 'X'.repeat(200) });
      expect(retryStatus).toBe(503);
      expect(originPosts).toBe(1);
      unregRetry();
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
      await realProxy.dispose();
      await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
      await new Promise<void>((resolve) => h2Origin.close(() => resolve()));
      await new Promise<void>((resolve) => h1Origin.close(() => resolve()));
    }
  });

  it('redacts body and query on first-gate localHandler 503 after OAuth unregister and scopes H2 marking/auth strictly to stream:true', async () => {
    const generated = createSelfSignedCopilotCert();
    let originPosts = 0;
    const h2Origin = http2.createSecureServer({ key: generated.key, cert: generated.cert, allowHTTP1: true });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (req, res) => {
      originPosts += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-nonstream', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
      });
    });
    const originPort = await new Promise<number>((resolve) => {
      h2Origin.listen(0, '127.0.0.1', () => {
        const addr = h2Origin.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const connectProxy = createHttpServer((_req, res) => { res.writeHead(405); res.end(); });
    connectProxy.on('connect', (_req, clientSocket, head) => {
      const upstreamSocket = netConnect({ host: '127.0.0.1', port: originPort });
      upstreamSocket.once('connect', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstreamSocket.write(head);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });
    const proxyPort = await new Promise<number>((resolve) => {
      connectProxy.listen(0, '127.0.0.1', () => {
        const addr = connectProxy.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const createRealProxy = realCreateAnthropicCompatProxy.fn!;
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    const sendReq = (
      proxyUrl: string,
      pathWithQuery: string,
      bodyObj: Record<string, unknown>,
      headers: Record<string, string>,
    ) => new Promise<number>((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      const u = new URL(pathWithQuery, proxyUrl);
      const req = httpRequest({
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          ...headers,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(payload);
    });

    try {
      for (const routeKind of ['normal', 'subagent'] as const) {
        const logs: Array<{ level: string; msg: string; ctx: Record<string, unknown> }> = [];
        const logger = {
          debug: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'debug', msg, ctx: ctx ?? {} }),
          info: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'info', msg, ctx: ctx ?? {} }),
          warn: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'warn', msg, ctx: ctx ?? {} }),
          error: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'error', msg, ctx: ctx ?? {} }),
          isDebugEnabled: () => true,
        };
        const sid = `redact-oauth-${routeKind}`;
        const tok = `tok-${sid}`;
        if (routeKind === 'normal') setSessionProvider(sid, 'copilot-business-direct');
        const unreg = registerPiProxySession(
          sid,
          tok,
          () => 'copilot-business-direct',
          routeKind === 'subagent' ? { scope: 'subagent-route' } : {},
        );
        setOAuthTokenReader(async () => {
          unreg();
          return BUSINESS_TOKEN;
        });

        const host = createAnthropicCompatProxyHost(createHostPorts(true));
        const realProxy = await createRealProxy({
          upstream: 'https://gateway.example.com',
          transformRequest: [],
          logger,
          debugDumpRequestBody: true,
          resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
          routingTransform: host.createModelRoutingTransform(),
          h2Keepalive: {
            tlsCaPemForTest: generated.cert,
            forkWorker: () => ({ postMessage() {}, kill() { return true; }, on() {} }),
          },
        });
        try {
          const status = await sendReq(
            realProxy.url,
            '/chat/completions?key=secret-oauth-query',
            { model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'SECRET_OAUTH_BODY' }] },
            {
              'x-cindy-pi-session-id': sid,
              'x-cindy-pi-session-token': tok,
              'x-cindy-pi-provider-id': 'copilot-business-direct',
            },
          );
          expect(status, routeKind).toBe(503);
          const serialized = JSON.stringify(logs);
          expect(serialized, routeKind).not.toContain('SECRET_OAUTH_BODY');
          expect(serialized, routeKind).not.toContain('secret-oauth-query');
        } finally {
          await realProxy.dispose();
          clearSessionProvider(sid);
        }
      }

      for (const enabled of [false, true] as const) {
        originPosts = 0;
        const sid = `nonstream-oauth-${enabled}`;
        const tok = `tok-${sid}`;
        setSessionProvider(sid, 'copilot-business-direct');
        const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
        setOAuthTokenReader(async () => {
          unreg();
          return BUSINESS_TOKEN;
        });

        const host = createAnthropicCompatProxyHost(createHostPorts(enabled));
        const routingTransform = host.createModelRoutingTransform();
        const capturedDecisions: Array<{ upstreamH2Keepalive?: boolean } | null> = [];
        const realProxy = await createRealProxy({
          upstream: 'https://gateway.example.com',
          transformRequest: [],
          resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
          routingTransform: async (body, ctx) => {
            const dec = await routingTransform(body, ctx);
            capturedDecisions.push(dec);
            return dec;
          },
          ...(enabled
            ? {
                h2Keepalive: {
                  tlsCaPemForTest: generated.cert,
                  forkWorker: () => { throw new Error('non-stream request must not fork H2 worker'); },
                },
              }
            : {}),
        });
        try {
          const status = await sendReq(
            realProxy.url,
            '/chat/completions',
            { model: 'gemini-4-neon', stream: false, messages: [{ role: 'user', content: 'hi' }] },
            {
              'x-cindy-pi-session-id': sid,
              'x-cindy-pi-session-token': tok,
              'x-cindy-pi-provider-id': 'copilot-business-direct',
            },
          );
          expect(status, `stream:false enabled=${enabled}`).toBe(200);
          expect(originPosts, `stream:false enabled=${enabled}`).toBe(1);
          expect(capturedDecisions[0]?.upstreamH2Keepalive, `stream:false enabled=${enabled}`).toBeUndefined();
        } finally {
          await realProxy.dispose();
          clearSessionProvider(sid);
        }
      }

      const earlyExitCases: Array<{
        label: string;
        setup: (sid: string, tok: string) => {
          onOAuth: () => void;
          cleanup: () => void;
        };
      }> = [
        {
          label: 'pooled_unreg',
          setup: (sid, tok) => {
            setSessionProvider(sid, 'pool-logical-provider');
            const unbind = bindPoolExecutionRoute(sid, {
              providerId: 'pool-logical-provider',
              connectionId: 'copilot-business-direct',
              logicalModel: 'gemini-4-neon',
              assertCurrent: () => {},
              captureTurnRejection: () => {},
            } as never);
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
            return {
              onOAuth: () => { unreg(); },
              cleanup: () => { unbind(); unreg(); clearSessionProvider(sid); },
            };
          },
        },
        {
          label: 'pooled_unbind',
          setup: (sid, tok) => {
            setSessionProvider(sid, 'pool-logical-provider');
            const unbind = bindPoolExecutionRoute(sid, {
              providerId: 'pool-logical-provider',
              connectionId: 'copilot-business-direct',
              logicalModel: 'gemini-4-neon',
              assertCurrent: () => {},
              captureTurnRejection: () => {},
            } as never);
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
            return {
              onOAuth: () => { unbind(); },
              cleanup: () => { unbind(); unreg(); clearSessionProvider(sid); },
            };
          },
        },
        {
          label: 'normal_mutation',
          setup: (sid, tok) => {
            setSessionProvider(sid, 'copilot-business-direct');
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
            return {
              onOAuth: () => {
                const mut = beginProviderRouteMutation('copilot-business-direct');
                mut.commit();
                mut();
              },
              cleanup: () => { unreg(); clearSessionProvider(sid); },
            };
          },
        },
        {
          label: 'subagent_mutation',
          setup: (sid, tok) => {
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct', { scope: 'subagent-route' });
            return {
              onOAuth: () => {
                const mut = beginProviderRouteMutation('copilot-business-direct');
                mut.commit();
                mut();
              },
              cleanup: () => { unreg(); },
            };
          },
        },
        {
          label: 'pooled_mutation',
          setup: (sid, tok) => {
            setSessionProvider(sid, 'pool-logical-provider');
            const unbind = bindPoolExecutionRoute(sid, {
              providerId: 'pool-logical-provider',
              connectionId: 'copilot-business-direct',
              logicalModel: 'gemini-4-neon',
              assertCurrent: () => {},
              captureTurnRejection: () => {},
            } as never);
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
            return {
              onOAuth: () => {
                const mut = beginProviderRouteMutation('copilot-business-direct');
                mut.commit();
                mut();
              },
              cleanup: () => { unbind(); unreg(); clearSessionProvider(sid); },
            };
          },
        },
        {
          label: 'normal_guest_release',
          setup: (sid, tok) => {
            const guest = registerGuestProviderRoute(sid, 'copilot-business-direct', () => true);
            const unreg = registerPiProxySession(sid, tok, () => 'copilot-business-direct');
            return {
              onOAuth: () => { guest.release(); },
              cleanup: () => { guest.release(); unreg(); clearSessionProvider(sid); },
            };
          },
        },
      ];

      for (const testCase of earlyExitCases) {
        const logs: Array<{ level: string; msg: string; ctx: Record<string, unknown> }> = [];
        const logger = {
          debug: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'debug', msg, ctx: ctx ?? {} }),
          info: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'info', msg, ctx: ctx ?? {} }),
          warn: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'warn', msg, ctx: ctx ?? {} }),
          error: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'error', msg, ctx: ctx ?? {} }),
          isDebugEnabled: () => true,
        };
        const sid = `early-exit-${testCase.label}`;
        const tok = `tok-${sid}`;
        const state = testCase.setup(sid, tok);
        setOAuthTokenReader(async () => {
          state.onOAuth();
          return BUSINESS_TOKEN;
        });

        let forkCount = 0;
        const host = createAnthropicCompatProxyHost(createHostPorts(true));
        const realProxy = await createRealProxy({
          upstream: 'https://gateway.example.com',
          transformRequest: [],
          logger,
          debugDumpRequestBody: true,
          resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
          routingTransform: host.createModelRoutingTransform(),
          h2Keepalive: {
            tlsCaPemForTest: generated.cert,
            forkWorker: () => {
              forkCount += 1;
              return { postMessage() {}, kill() { return true; }, on() {} };
            },
          },
        });
        try {
          const status = await sendReq(
            realProxy.url,
            `/chat/completions?key=early-secret-${testCase.label}`,
            { model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: `EARLY_BODY_${testCase.label}` }] },
            {
              'x-cindy-pi-session-id': sid,
              'x-cindy-pi-session-token': tok,
              'x-cindy-pi-provider-id': 'copilot-business-direct',
            },
          );
          expect(status, testCase.label).toBe(503);
          expect(forkCount, testCase.label).toBe(0);
          const serialized = JSON.stringify(logs);
          expect(serialized, testCase.label).not.toContain(`early-secret-${testCase.label}`);
          expect(serialized, testCase.label).not.toContain(`EARLY_BODY_${testCase.label}`);
        } finally {
          await realProxy.dispose();
          state.cleanup();
        }
      }

      for (const contrast of ['off_mode', 'on_non_target_spoof', 'on_non_target_nonstream'] as const) {
        const logs: Array<{ level: string; msg: string; ctx: Record<string, unknown> }> = [];
        const logger = {
          debug: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'debug', msg, ctx: ctx ?? {} }),
          info: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'info', msg, ctx: ctx ?? {} }),
          warn: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'warn', msg, ctx: ctx ?? {} }),
          error: (msg: string, ctx?: Record<string, unknown>) => logs.push({ level: 'error', msg, ctx: ctx ?? {} }),
          isDebugEnabled: () => true,
        };
        const sid = `early-contrast-${contrast}`;
        const tok = `tok-${sid}`;
        const providerId = contrast === 'on_non_target_spoof' ? 'copilot-spoof-host' : 'copilot-business-direct';
        setSessionProvider(sid, providerId);
        const unreg = registerPiProxySession(sid, tok, () => providerId);
        setOAuthTokenReader(async () => {
          const mut = beginProviderRouteMutation(providerId);
          mut.commit();
          mut();
          return BUSINESS_TOKEN;
        });

        const host = createAnthropicCompatProxyHost(createHostPorts(contrast !== 'off_mode'));
        const realProxy = await createRealProxy({
          upstream: 'https://gateway.example.com',
          transformRequest: [],
          logger,
          debugDumpRequestBody: true,
          resolveOutboundProxy: () => `http://127.0.0.1:${proxyPort}`,
          routingTransform: host.createModelRoutingTransform(),
          ...(contrast !== 'off_mode'
            ? {
                h2Keepalive: {
                  tlsCaPemForTest: generated.cert,
                  forkWorker: () => ({ postMessage() {}, kill() { return true; }, on() {} }),
                },
              }
            : {}),
        });
        try {
          const status = await sendReq(
            realProxy.url,
            `/chat/completions?key=contrast-query-${contrast}`,
            {
              model: 'gemini-4-neon',
              stream: contrast !== 'on_non_target_nonstream',
              messages: [{ role: 'user', content: `CONTRAST_BODY_${contrast}` }],
            },
            {
              'x-cindy-pi-session-id': sid,
              'x-cindy-pi-session-token': tok,
              'x-cindy-pi-provider-id': providerId,
            },
          );
          expect(status, contrast).toBe(503);
          const serialized = JSON.stringify(logs);
          expect(serialized, contrast).toContain(`contrast-query-${contrast}`);
          expect(serialized, contrast).toContain(`CONTRAST_BODY_${contrast}`);
        } finally {
          await realProxy.dispose();
          unreg();
          clearSessionProvider(sid);
        }
      }

      capturedProxyOptions.length = 0;
      const hostIngress = createAnthropicCompatProxyHost(createHostPorts(true));
      await hostIngress.ensureAnthropicCompatProxyReady();
      const ingressOpt = capturedProxyOptions[0]?.h2Keepalive as {
        isIngressSensitiveCandidate?: (ctx: {
          method: string;
          url: string;
          headers: Record<string, string>;
        }) => boolean;
      };
      expect(typeof ingressOpt?.isIngressSensitiveCandidate).toBe('function');
      expect(ingressOpt.isIngressSensitiveCandidate!({
        method: 'POST',
        url: '/chat/completions?key=s',
        headers: {
          'x-cindy-pi-session-id': 'pi-ing-1',
          'x-cindy-pi-provider-id': 'copilot-business-direct',
        },
      })).toBe(true);
      expect(ingressOpt.isIngressSensitiveCandidate!({
        method: 'POST',
        url: '/chat/completions?key=s',
        headers: {
          'x-cindy-pi-session-id': 'pi-ing-2',
          'x-cindy-pi-provider-id': 'copilot-spoof-host',
        },
      })).toBe(false);
      expect(ingressOpt.isIngressSensitiveCandidate!({
        method: 'POST',
        url: '/v1/messages?key=s',
        headers: {},
      })).toBe(false);
    } finally {
      setOAuthTokenReader(async () => BUSINESS_TOKEN);
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
      await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
      await new Promise<void>((resolve) => h2Origin.close(() => resolve()));
    }
  });

  it('probes early redaction candidates read-only without pinning session model interface snapshots or overriding auth/routing errors', async () => {
    const snapDir = mkdtempSync(path.join(tmpdir(), 'cindy-h2-snap-'));
    const countJsonSnapshots = (dir: string): number => {
      let total = 0;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += countJsonSnapshots(full);
        else if (entry.name.endsWith('.json')) total += 1;
      }
      return total;
    };
    const registry = structuredClone(BUNDLED_CATALOG.modelRegistry);
    const kimiProvider = buildUserProvider(
      {
        id: 'kimi-non-target-snap',
        name: 'Kimi Non-Target Snapshot',
        auth: { method: 'apiKey' },
        runtimes: {
          pi: {
            baseUrl: 'https://api.kimi.com/coding/v1',
            catalogPresetId: 'moonshot-kimi-code',
            wireProtocol: 'openai-chat',
            models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }],
          },
        },
      },
      { modelRegistry: registry },
    );
    expect(kimiProvider.models.pi?.[0]?.selectedInterface).toBeDefined();
    const unavailableProvider = {
      ...kimiProvider,
      id: 'kimi-unavailable-interface',
      models: {
        ...kimiProvider.models,
        pi: (kimiProvider.models.pi ?? []).map((m) => ({ ...m, interfaceUnavailable: true })),
      },
    };
    setCustomProviders([kimiProvider, unavailableProvider]);
    setCustomProviderKeyReader(() => 'fake-kimi-key');
    configureSessionModelInterfaceStorage(() => snapDir);

    const invokeLocalStatus = async (decision: Awaited<ReturnType<ReturnType<ReturnType<typeof createAnthropicCompatProxyHost>['createModelRoutingTransform']>>>) => {
      let status = 0;
      let body = '';
      if (decision?.localHandler) {
        await decision.localHandler({
          rawBody: Buffer.alloc(0),
          parsedBody: undefined,
          ctx: { reqId: 1, method: 'POST', url: '/chat/completions', headers: {} },
          res: {
            headersSent: false,
            writeHead: (code: number) => { status = code; },
            end: (chunk?: string) => { body = String(chunk ?? ''); },
          } as never,
        });
      }
      return { status, body };
    };

    try {
      for (const enabled of [false, true] as const) {
        const host = createAnthropicCompatProxyHost(createHostPorts(enabled));
        const route = host.createModelRoutingTransform();
        const before = countJsonSnapshots(snapDir);

        const unregSid = `snap-unreg-${enabled}`;
        const unregDecision = await route(
          { model: 'k3.1-pro', stream: true },
          {
            reqId: 1,
            method: 'POST',
            url: '/chat/completions',
            headers: {
              'x-cindy-pi-session-id': unregSid,
              'x-cindy-pi-session-token': 'invalid-tok',
              'x-cindy-pi-provider-id': 'kimi-non-target-snap',
            },
          },
        );
        expect((await invokeLocalStatus(unregDecision)).status, `unreg enabled=${enabled}`).toBe(401);
        expect(countJsonSnapshots(snapDir), `unreg snapshots enabled=${enabled}`).toBe(before);

        const guestSid = `snap-guest-deny-${enabled}`;
        const guestTok = `tok-${guestSid}`;
        const guest = registerGuestProviderRoute(guestSid, 'kimi-non-target-snap', () => false);
        const unregGuest = registerPiProxySession(guestSid, guestTok, () => 'kimi-non-target-snap');
        try {
          const guestDecision = await route(
            { model: 'k3.1-pro', stream: true },
            {
              reqId: 2,
              method: 'POST',
              url: '/chat/completions',
              headers: {
                'x-cindy-pi-session-id': guestSid,
                'x-cindy-pi-session-token': guestTok,
                'x-cindy-pi-provider-id': 'kimi-non-target-snap',
              },
            },
          );
          expect((await invokeLocalStatus(guestDecision)).status, `guest deny enabled=${enabled}`).toBe(403);
          expect(countJsonSnapshots(snapDir), `guest deny snapshots enabled=${enabled}`).toBe(before);
        } finally {
          guest.release();
          unregGuest();
          clearSessionProvider(guestSid);
        }

        const validSid = `snap-valid-noselected-${enabled}`;
        const validTok = `tok-${validSid}`;
        const unregValid = registerPiProxySession(validSid, validTok, () => 'kimi-non-target-snap');
        try {
          const validDecision = await route(
            { model: 'k3.1-pro', stream: true },
            {
              reqId: 3,
              method: 'POST',
              url: '/chat/completions',
              headers: {
                'x-cindy-pi-session-id': validSid,
                'x-cindy-pi-session-token': validTok,
                'x-cindy-pi-provider-id': 'kimi-non-target-snap',
              },
            },
          );
          expect(validDecision?.localHandler, `valid non-H2 enabled=${enabled}`).toBeUndefined();
          expect(validDecision?.upstreamH2Keepalive, `valid non-H2 flag enabled=${enabled}`).toBeUndefined();
          expect(validDecision?.suppressSensitiveLogs, `valid non-H2 redact enabled=${enabled}`).toBeUndefined();
          expect(countJsonSnapshots(snapDir), `valid non-H2 snapshots enabled=${enabled}`).toBe(before);
        } finally {
          unregValid();
        }

        const throwSid = `snap-throw-probe-${enabled}`;
        const throwDecision = await route(
          { model: 'k3.1-pro', stream: true },
          {
            reqId: 4,
            method: 'POST',
            url: '/chat/completions',
            headers: {
              'x-cindy-pi-session-id': throwSid,
              'x-cindy-pi-session-token': 'invalid-tok',
              'x-cindy-pi-provider-id': 'kimi-unavailable-interface',
            },
          },
        );
        const throwRes = await invokeLocalStatus(throwDecision);
        expect(throwRes.status, `probe throw auth status enabled=${enabled}`).toBe(401);
        expect(throwRes.body, `probe throw auth code enabled=${enabled}`).toContain('invalid_pi_session_token');
        expect(countJsonSnapshots(snapDir), `probe throw snapshots enabled=${enabled}`).toBe(before);
      }
    } finally {
      configureSessionModelInterfaceStorage(() => null);
      rmSync(snapDir, { recursive: true, force: true });
    }
  });
});
