import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { DiscordHistoryMessage } from '@cindy/im';

import {
  createLoopbackCertificate,
  listenOnAvailableLoopbackPort,
} from '../../../../../../../packages/anthropic-compat-proxy/src/test-loopback-server.js';
import { createBotDiscordIM, discordIm } from '../../host';
import { resetOutboundFetchStateForTest } from '../../../maker-host/outbound-fetch.desktop';
import { resetOutboundProxyResolverStateForTest } from '../../../maker-host/outbound-proxy-resolver';

const { logLines, resolveProxy, secrets } = vi.hoisted(() => ({
  logLines: [] as unknown[][],
  resolveProxy: vi.fn<(url: string) => Promise<string>>(),
  secrets: new Map<string, string>(),
}));

// The TLS fixture dials loopback, so its SSRF preflight also needs a fixed DNS answer.
vi.mock('node:dns/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: async (hostname: string) => {
    if (hostname !== 'discord.com') throw new Error('Unexpected DNS lookup in Discord fixture');
    return [{ address: '93.184.216.34', family: 4 }];
  },
}));

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  return {
    ...actual,
    session: { defaultSession: { ...actual.session.defaultSession, resolveProxy } },
  };
});

// Only the outbound dependency and Discord assemblies are under test. Keep
// management, media, and database startup outside this network fixture.
vi.mock('../../../host-settings/managementAuthorization', () => ({ openManagementAuthorization: vi.fn() }));
vi.mock('../../../host-settings/managementCalls', () => ({ registerCloudImCall: vi.fn() }));
vi.mock('../../../localDb/client/current', () => ({ getDbClient: vi.fn() }));
vi.mock('../../../accountScopeBridge', () => ({
  imHostAccountScope: { capture: () => 'fixture-account', isCurrent: () => true },
}));
vi.mock('../../shared/personalChannelIpc', () => ({ clearPersonalChannelState: vi.fn() }));
vi.mock('../../wechat/WechatIM', () => ({
  WechatIM: class { async setCompatibilityDisabled() {} },
  WECHAT_AUTH_BASE_URL: '',
}));
vi.mock('../../../imageCacheStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../../cindy-media/blobStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../../cindy-media/integrationCache', () => ({ integrationCacheGet: vi.fn(), integrationCachePut: vi.fn() }));
vi.mock('../../../cindy-media/ledger', () => ({ pinBlob: vi.fn() }));

vi.mock('../../ownerScopedStorage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../ownerScopedStorage')>(),
  ownerScopedImSecrets: {
    read: (key: string) => secrets.get(key) ?? null,
    remove: (key: string) => secrets.delete(key),
    write: (key: string, value: string) => Boolean(secrets.set(key, value)),
    isAvailable: () => true,
  },
  ownerScopedImSecretRevision: () => 'fixture-revision',
  ownerScopedImUserDataPath: (...parts: string[]) => ['/tmp/cindy-discord-gateway-proxy-test', ...parts].join('/'),
}));

vi.mock('../../../logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../logger')>(),
  createLogger: () => {
    const capture = (...args: unknown[]) => logLines.push(args);
    return { trace: capture, debug: capture, info: capture, warn: capture, error: capture, fatal: capture };
  },
}));

const restHost = 'discord.com';
const initialHost = 'discord-gateway-fixture.invalid';
const resumeHost = 'discord-resume-fixture.invalid';
const fixtureHosts = [restHost, initialHost, resumeHost];
const bot = { id: '222222222222222222', username: 'Fixture Bot', discriminator: '0000', bot: true, avatar: null };
const user = 'synthetic-desktop-proxy-user';
const password = 'synthetic-desktop-proxy-password';
const basic = Buffer.from(`${user}:${password}`).toString('base64');
const token = 'synthetic-discord-bot.0000.connection';
const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];

describe('Desktop Discord Gateway proxy (loopback integration)', () => {
  const direct: string[] = [];
  const connects: string[] = [];
  const cdnPaths: string[] = [];
  const tunnels = new Set<Duplex>();
  const gateway = new WebSocketServer({ noServer: true });
  let active: WebSocket | undefined;
  let resumes = 0;
  let targetPort: number;
  let proxyPort: number;
  let certificate: Awaited<ReturnType<typeof createLoopbackCertificate>>;
  let target: ReturnType<typeof createTlsServer>;
  let requireAuth = false;
  let rejectResume = false;
  const gatewayUrl = (hostname: string) => `wss://${hostname}:${targetPort}/gateway`;
  const proxy = createServer()
    .on('connect', (request, client, head) => {
      const authority = request.url ?? '';
      connects.push(authority);
      const resumeRejected = rejectResume && authority === `${resumeHost}:${targetPort}`;
      if (resumeRejected) rejectResume = false;
      if (resumeRejected || (requireAuth && request.headers['proxy-authorization'] !== `Basic ${basic}`)) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        return;
      }
      if (![restHost + ':443', `${initialHost}:${targetPort}`, `${resumeHost}:${targetPort}`].includes(authority)) {
        client.destroy();
        return;
      }
      tunnels.add(client);
      const upstream = connect(targetPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      client.once('close', () => { tunnels.delete(client); upstream.destroy(); });
      client.once('error', () => upstream.destroy());
      upstream.once('error', () => client.destroy());
    });

  beforeAll(async () => {
    certificate = await createLoopbackCertificate(fixtureHosts);
    target = createTlsServer(certificate, (request, response) => {
      if (request.url === '/cdn/redirect') {
        cdnPaths.push(request.url);
        response.writeHead(302, { location: `https://${initialHost}:${targetPort}/cdn/file.txt` }).end();
        return;
      }
      if (request.url === '/cdn/file.txt') {
        cdnPaths.push(request.url);
        response.writeHead(200, { 'content-type': 'text/plain' }).end('fixture attachment');
        return;
      }
      if (request.url !== '/api/v10/gateway/bot' || request.headers.authorization !== 'Bot ' + token) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        url: gatewayUrl(initialHost), shards: 1,
        session_start_limit: { total: 1000, remaining: 999, reset_after: 60_000, max_concurrency: 1 },
      }));
    });
    target.on('upgrade', (request, socket, head) => gateway.handleUpgrade(request, socket, head, (ws) => {
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
      ws.on('message', (raw) => {
        const { op, d } = JSON.parse(String(raw));
        if (op === 1) ws.send(JSON.stringify({ op: 11, d: null }));
        if (op === 2 && d.token === token) {
          active = ws;
          ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: {
            v: 10, session_id: 'fixture-session', resume_gateway_url: gatewayUrl(resumeHost),
            application: { id: bot.id, flags: 0 }, user: bot, guilds: [],
          } }));
        }
        if (op === 6 && d.token === token && d.session_id === 'fixture-session' && d.seq === 1) {
          active = ws;
          resumes++;
          ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 2, d: {} }));
        }
      });
    }));
    targetPort = await listenOnAvailableLoopbackPort(target);
    proxyPort = await listenOnAvailableLoopbackPort(proxy);
  });

  afterEach(() => {
    resetOutboundFetchStateForTest();
    resetOutboundProxyResolverStateForTest();
    resolveProxy.mockReset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    secrets.clear();
    logLines.length = direct.length = connects.length = cdnPaths.length = resumes = 0;
    active = undefined;
  });

  afterAll(async () => {
    for (const ws of gateway.clients) ws.terminate();
    for (const client of tunnels) client.destroy();
    const servers = [target, proxy].filter(server => server?.listening);
    await Promise.all(servers.map(server => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    })));
    await new Promise<void>(resolve => gateway.close(() => resolve()));
  });

  // #14000 follow-up: exercise both main-process assemblies with the real REST
  // discovery and patched SDK, including a different authority in RESUME.
  it.each([
    ['personal', 'env'],
    ['companion', 'system'],
    ['personal', 'direct'],
  ] as const)('%s Discord connects and resumes using the %s route', async (entry, route) => {
    for (const key of proxyKeys) vi.stubEnv(key, undefined);
    requireAuth = route === 'env';
    rejectResume = requireAuth;
    if (requireAuth) vi.stubEnv('HTTPS_PROXY', `http://${user}:${password}@127.0.0.1:${proxyPort}`);
    resolveProxy.mockResolvedValue(route === 'system' ? `PROXY 127.0.0.1:${proxyPort}` : 'DIRECT');
    const dial = tls.connect;
    vi.spyOn(tls, 'connect').mockImplementation((...args: unknown[]) => {
      const options = args[0] as tls.ConnectionOptions;
      const hostname = options?.servername;
      if (!hostname || !fixtureHosts.includes(hostname)) throw new Error('Unexpected TLS route in Discord fixture');
      if (!options.socket) direct.push(hostname);
      args[0] = {
        ...options, ca: certificate.cert,
        ...(!options.socket && { host: '127.0.0.1', port: targetPort }),
      };
      return Reflect.apply(dial, tls, args);
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logLines.push(args); });
    const prefix = entry === 'companion' ? 'test-companion-' : '';
    secrets.set(prefix + 'discord-bot-token', token);
    secrets.set(prefix + 'discord-bot-lifecycle-announcement', 'false');
    const im = entry === 'companion' ? createBotDiscordIM(prefix) : discordIm;
    const states: unknown[] = [];
    const unsubscribe = im.onStatusChange(status => states.push(status));
    try {
      await im.init();
      expect(im.getStatus()).toEqual({ kind: 'connected', appId: bot.username });
      if (route !== 'direct') expect(direct).toEqual([]);

      active?.terminate();
      await vi.waitFor(() => {
        expect(resumes).toBe(1);
        expect(im.getStatus()).toMatchObject({ kind: 'connected' });
      }, { timeout: 3000 });

      const resumeAuthority = `${resumeHost}:${targetPort}`;
      expect(connects).toEqual(route === 'direct' ? [] : [
        restHost + ':443', `${initialHost}:${targetPort}`, resumeAuthority,
        ...(requireAuth ? [resumeAuthority] : []),
      ]);
      if (route === 'direct') expect(direct.filter(host => host !== restHost)).toEqual([initialHost, resumeHost]);
      else expect(direct).toEqual([]);
      if (route === 'system') {
        expect(resolveProxy).toHaveBeenCalledWith(`https://${resumeHost}:${targetPort}/gateway`);
      }
      if (requireAuth) expect(JSON.stringify(logLines)).toContain('407');
      const observed = JSON.stringify([logLines, states, im.getConfigState()]);
      for (const secret of [user, password, basic, token]) {
        expect(observed.includes(secret), 'credential leaked into logs or status').toBe(false);
      }
    } finally {
      unsubscribe();
      await im.dispose();
    }
  });

  // Production entry: the desktop personal Discord assembly's historical
  // attachment downloader. Minimal failure input: a Discord CDN 302. The
  // guarded fetch must reject it before the target is requested (unit tier).
  it('desktop Discord history attachments reject CDN redirects without a proxy', async () => {
    for (const key of proxyKeys) vi.stubEnv(key, undefined);
    resolveProxy.mockResolvedValue('DIRECT');
    const dial = tls.connect;
    vi.spyOn(tls, 'connect').mockImplementation((...args: unknown[]) => {
      const options = args[0] as tls.ConnectionOptions;
      const hostname = options?.servername;
      if (!hostname || !fixtureHosts.includes(hostname)) throw new Error('Unexpected TLS route in Discord fixture');
      if (!options.socket) direct.push(hostname);
      args[0] = {
        ...options, ca: certificate.cert,
        ...(!options.socket && { host: '127.0.0.1', port: targetPort }),
      };
      return Reflect.apply(dial, tls, args);
    });
    secrets.set('discord-bot-token', token);
    secrets.set('discord-bot-lifecycle-announcement', 'false');
    const history: DiscordHistoryMessage = {
      id: 'history-attachment',
      channelId: '222222222222222222',
      author: { id: '333333333333333333', name: 'Fixture user', bot: false },
      text: '', timestamp: Date.now(), contentUnavailable: false,
      attachments: [{
        id: 'attachment-1', name: 'proof.txt', size: 16, contentType: 'text/plain',
        url: `https://${restHost}:${targetPort}/cdn/redirect`,
      }],
    };
    const captureTools = vi.spyOn(discordIm, 'captureTools').mockReturnValue({
      assertCurrent: () => undefined,
    } as never);
    try {
      await discordIm.init();
      const result = await discordIm.downloadHistoryAttachments('g/111111111111111111/222222222222222222', history);
      expect(result.attachments).toEqual([]);
      expect(result.unsupported).toEqual([{ type: 'download', label: 'proof.txt' }]);
      expect(cdnPaths).toEqual(['/cdn/redirect']);
    } finally {
      captureTools.mockRestore();
      await discordIm.dispose();
    }
  });
});
