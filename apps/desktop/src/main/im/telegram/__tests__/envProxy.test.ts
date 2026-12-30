import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createLoopbackCertificate,
  listenOnAvailableLoopbackPort,
} from '../../../../../../../packages/anthropic-compat-proxy/src/test-loopback-server.js';
import { configureUndiciHttp1GlobalDispatcher } from '../../../maker-host/undiciHttp1Policy.js';
import { resetOutboundFetchStateForTest } from '../../../maker-host/outbound-fetch.desktop';
import { resetOutboundProxyResolverStateForTest } from '../../../maker-host/outbound-proxy-resolver';
import { createBotTelegramIM, telegramIm } from '../../host';

const { logLines, resolveProxy, secrets } = vi.hoisted(() => ({
  logLines: [] as unknown[][],
  resolveProxy: vi.fn<(url: string) => Promise<string>>(),
  secrets: new Map<string, string>(),
}));

vi.mock('node:dns/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: async (hostname: string) => {
    if (hostname !== 'api.telegram.org') throw new Error('Unexpected DNS lookup in Telegram fixture');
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
    readResult: (key: string) => (secrets.has(key) ? { kind: 'value', value: secrets.get(key)! } : { kind: 'missing' }),
    remove: (key: string) => void secrets.delete(key),
    write: (key: string, value: string) => Boolean(secrets.set(key, value)),
    isAvailable: () => true,
  },
  ownerScopedImSecretRevision: () => 'fixture-revision',
  ownerScopedImUserDataPath: (...parts: string[]) => ['/tmp/cindy-telegram-env-proxy-test', ...parts].join('/'),
}));

vi.mock('../../../logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../logger')>(),
  createLogger: () => {
    const capture = (...args: unknown[]) => logLines.push(args);
    return { trace: capture, debug: capture, info: capture, warn: capture, error: capture, fatal: capture };
  },
}));

const restHost = 'api.telegram.org';
const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
const token = '999:synthetic-telegram-bot-token';
const user = 'synthetic-telegram-proxy-user';
const password = 'synthetic-telegram-proxy-password';

describe('Desktop Telegram bot reaches api.telegram.org through HTTPS_PROXY', () => {
  const tunnels: string[] = [];
  const requests: string[] = [];
  let target: ReturnType<typeof createTlsServer>;
  let proxy: ReturnType<typeof createServer>;
  let targetPort: number;
  let proxyPort: number;
  let certificate: Awaited<ReturnType<typeof createLoopbackCertificate>>;

  beforeAll(async () => {
    certificate = await createLoopbackCertificate([restHost]);
    target = createTlsServer(certificate, (request, response) => {
      const method = request.url?.split('/').pop() ?? '';
      requests.push(method);
      if (method === 'getUpdates') return;
      const result =
        method === 'getWebhookInfo'
          ? { url: '' }
          : method === 'getMe'
            ? { id: 999, is_bot: true, first_name: 'Cindy', username: 'fixture_bot' }
            : true;
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    });
    proxy = createServer().on('connect', (request, client, head) => {
      tunnels.push(request.url ?? '');
      const upstream = connect(targetPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client).pipe(upstream);
      });
      client.once('close', () => upstream.destroy());
      client.once('error', () => upstream.destroy());
      upstream.once('error', () => client.destroy());
    });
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
    tunnels.length = requests.length = logLines.length = 0;
  });

  afterAll(async () => {
    for (const server of [target, proxy].filter(server => server?.listening)) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  });

  const routeTlsThroughFixture = (): void => {
    const dial = tls.connect;
    vi.spyOn(tls, 'connect').mockImplementation((...args: unknown[]) => {
      const options = args[0] as tls.ConnectionOptions;
      args[0] = {
        ...options,
        ca: certificate.cert,
        ...(!options.socket && { host: '127.0.0.1', port: targetPort }),
      };
      return Reflect.apply(dial, tls, args);
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logLines.push(args); });
  };

  const companionBehavior = () => ({ emojiReactions: 'minimal', replyQuoteGroup: 'first', replyQuoteDm: 'off' }) as const;

  it.each(['personal', 'companion'] as const)(
    'routes %s Telegram through the env proxy even after configureUndiciHttp1GlobalDispatcher replaces the global dispatcher',
    async (entry) => {
      for (const key of proxyKeys) vi.stubEnv(key, undefined);
      vi.stubEnv('HTTPS_PROXY', `http://${user}:${password}@127.0.0.1:${proxyPort}`);
      resolveProxy.mockResolvedValue('DIRECT');
      configureUndiciHttp1GlobalDispatcher();
      routeTlsThroughFixture();

      const prefix = entry === 'companion' ? 'test-companion-' : '';
      secrets.set(`${prefix}telegram-bot-token`, token);
      secrets.set(`${prefix}telegram-owner-user-id`, '111');
      const im = entry === 'companion'
        ? createBotTelegramIM(prefix, { behavior: companionBehavior })
        : telegramIm;
      try {
        await im.init();
        expect(im.getStatus()).toMatchObject({ kind: 'connected', appId: '999' });
        expect(tunnels).toContain(`${restHost}:443`);
        expect(requests).toEqual(expect.arrayContaining(['getWebhookInfo', 'getMe']));
        expect(JSON.stringify(logLines)).not.toContain(token);
      } finally {
        await im.dispose();
      }
    },
  );

  it('logs the transport failure cause instead of only reporting "network unreachable"', async () => {
    for (const key of proxyKeys) vi.stubEnv(key, undefined);
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9');
    resolveProxy.mockResolvedValue('DIRECT');
    configureUndiciHttp1GlobalDispatcher();
    secrets.set('fail-telegram-bot-token', token);
    secrets.set('fail-telegram-owner-user-id', '111');

    const im = createBotTelegramIM('fail-', { behavior: companionBehavior });
    try {
      await im.init();
      expect(im.getStatus()).toMatchObject({ kind: 'error', code: 'network' });
      const logged = JSON.stringify(logLines);
      expect(logged).toContain('ECONNREFUSED');
      expect(logged).not.toContain(token);
    } finally {
      await im.dispose();
    }
  });
});
