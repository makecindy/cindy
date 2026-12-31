import http from 'node:http';
import { connect as netConnect, createServer, type Server, type Socket } from 'node:net';
import { Worker } from 'node:worker_threads';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { startSocks5Stub, type Socks5Stub } from '../../../../../../packages/anthropic-compat-proxy/src/test-socks5-stub.js';
import { closeCliProxyBridge, ensureCliProxyBridge } from '../cli-proxy-bridge.js';
import { createOutboundProxyResolver } from '../outboundProxyResolverCore.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await closeCliProxyBridge();
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.unstubAllEnvs();
});

function closeServer(server: Server | http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function listen(server: Server | http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => closeServer(server));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function closedLoopbackPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

function startEchoServer(): Promise<number> {
  return listen(createServer((socket) => socket.pipe(socket)));
}

async function startHttpConnectProxy(tunnelToPort: number) {
  const targets: string[] = [];
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (req, client: Socket) => {
    targets.push(req.url ?? '');
    const upstream = netConnect(tunnelToPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  return { port: await listen(server), targets, close: () => closeServer(server) };
}

async function startStub(options: Parameters<typeof startSocks5Stub>[0]): Promise<Socks5Stub> {
  const stub = await startSocks5Stub(options);
  cleanups.push(() => stub.close());
  return stub;
}

function bridgePort(url: string): number {
  return Number(new URL(url).port);
}

function exchange(port: number, request: string, until: string, followUp?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, '127.0.0.1');
    let received = '';
    let sent = false;
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
      if (followUp && !sent && received.includes('\r\n\r\n')) {
        sent = true;
        socket.write(followUp);
      }
      if (received.includes(until)) {
        socket.destroy();
        resolve(received);
      }
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
    socket.write(request);
  });
}

const connectTo = (authority: string) => `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;

function useSystemProxyResolver(resolveProxy: (url: string) => Promise<string>) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'CINDY_CLI_PROXY_BRIDGE_URL']) {
    vi.stubEnv(key, undefined);
  }
  return createOutboundProxyResolver({
    isAppReady: () => true,
    getProxySession: () => ({ resolveProxy }),
    systemProxyFailureDetail: () => undefined,
  });
}

describe('cli-proxy-bridge', () => {
  it('SOCKS5 出口:经代理打隧道,域名交给代理解析,数据原样双向转发', async () => {
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const resolver = vi.fn(async () => `socks5://127.0.0.1:${stub.port}`);
    const url = await ensureCliProxyBridge(resolver);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const received = await exchange(bridgePort(url), connectTo('api.anthropic.com:443'), 'ping', 'ping');
    expect(received).toContain('HTTP/1.1 200 Connection Established');
    expect(received).toContain('ping');
    expect(resolver).toHaveBeenCalledWith('https://api.anthropic.com/');
    expect(stub.requests).toEqual([expect.objectContaining({ host: 'api.anthropic.com', port: 443 })]);
  });

  it('HTTP 代理出口:经上游 CONNECT', async () => {
    const echoPort = await startEchoServer();
    const proxy = await startHttpConnectProxy(echoPort);
    const url = await ensureCliProxyBridge(async () => `http://127.0.0.1:${proxy.port}`);
    const received = await exchange(bridgePort(url), connectTo('claude.ai:443'), 'hello', 'hello');
    expect(received).toContain('HTTP/1.1 200 Connection Established');
    expect(received).toContain('hello');
    expect(proxy.targets).toEqual(['claude.ai:443']);
  });

  it('按目标逐条判定:PAC 例外 / 内网主机直连,其余走代理', async () => {
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const resolver = vi.fn(async (target: string) =>
      target.startsWith('https://127.0.0.1') ? null : `socks5://127.0.0.1:${stub.port}`);
    const url = await ensureCliProxyBridge(resolver);

    const direct = await exchange(bridgePort(url), connectTo(`127.0.0.1:${echoPort}`), 'intranet', 'intranet');
    expect(direct).toContain('intranet');
    expect(resolver).toHaveBeenCalledWith(`https://127.0.0.1:${echoPort}/`);
    expect(stub.requests).toEqual([]);

    await exchange(bridgePort(url), connectTo('api.anthropic.com:443'), 'x', 'x');
    expect(stub.requests).toEqual([expect.objectContaining({ host: 'api.anthropic.com', port: 443 })]);
  });

  it('CONNECT 到 80 端口也能解析目标', async () => {
    const stub = await startStub({ tunnelToPort: await startEchoServer() });
    const resolver = vi.fn(async () => `socks5://127.0.0.1:${stub.port}`);
    const url = await ensureCliProxyBridge(resolver);
    await exchange(bridgePort(url), connectTo('example.test:80'), 'x', 'x');
    expect(resolver).toHaveBeenCalledWith('https://example.test:80/');
    expect(stub.requests).toEqual([expect.objectContaining({ host: 'example.test', port: 80 })]);
  });

  it('只接受 CONNECT:明文 HTTP 请求 405,不做正向代理', async () => {
    const resolver = vi.fn(async () => null);
    const url = await ensureCliProxyBridge(resolver);
    const received = await exchange(
      bridgePort(url),
      'GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n',
      'CONNECT only',
    );
    expect(received).toContain('405');
    expect(resolver).not.toHaveBeenCalled();
  });

  it.each([
    [0x05, 'Bad Gateway - upstream connection refused'],
    [0x02, 'Bad Gateway'],
  ])('returns a fixed 502 reason for SOCKS5 reply %s', async (replyCode, reason) => {
    const stub = await startStub({ replyCode });
    const url = await ensureCliProxyBridge(async () => `socks5://127.0.0.1:${stub.port}`);
    const received = await exchange(bridgePort(url), connectTo('provider.example:443'), '\r\n\r\n');
    expect(received).toBe(`HTTP/1.1 502 ${reason}\r\n\r\n`);
  });

  it('returns a fixed timeout reason when the SOCKS5 handshake stalls', async () => {
    const port = await listen(createServer(socket => socket.resume()));
    const url = await ensureCliProxyBridge(async () => `socks5://127.0.0.1:${port}`, {
      upstreamConnectTimeoutMs: 100,
    });

    const received = await exchange(bridgePort(url), connectTo('provider.example:443'), '\r\n\r\n');
    expect(received).toBe('HTTP/1.1 502 Bad Gateway - upstream connection timed out\r\n\r\n');
  });

  it('returns a fixed timeout reason when the upstream HTTP proxy stalls', async () => {
    const proxy = http.createServer();
    proxy.on('connect', (_req, socket) => socket.on('end', () => socket.end()).resume());
    const port = await listen(proxy);
    const url = await ensureCliProxyBridge(async () => `http://127.0.0.1:${port}`, {
      upstreamConnectTimeoutMs: 100,
    });

    const received = await exchange(bridgePort(url), connectTo('provider.example:443'), '\r\n\r\n');
    expect(received).toBe('HTTP/1.1 502 Bad Gateway - upstream connection timed out\r\n\r\n');
  });

  it('复用同一个端口;新隧道用最近一次给的解析器', async () => {
    const echoPort = await startEchoServer();
    const first = await startStub({ tunnelToPort: echoPort });
    const second = await startStub({ tunnelToPort: echoPort });
    const urlA = await ensureCliProxyBridge(async () => `socks5://127.0.0.1:${first.port}`);
    const urlB = await ensureCliProxyBridge(async () => `socks5://127.0.0.1:${second.port}`);
    expect(urlB).toBe(urlA);
    await exchange(bridgePort(urlB), connectTo('claude.ai:443'), 'x', 'x');
    expect(first.requests).toEqual([]);
    expect(second.requests).toEqual([expect.objectContaining({ host: 'claude.ai', port: 443 })]);
  });

  it('主线程同步阻塞期间，已缓存目标仍能建立 CONNECT 并完成来回转发', async () => {
    const forwarded = new Int32Array(new SharedArrayBuffer(4));
    const peer = new Worker(`
      const http = require('node:http');
      const net = require('node:net');
      const { parentPort, workerData: forwarded } = require('node:worker_threads');
      const established = 'HTTP/1.1 200 Connection Established' + String.fromCharCode(13, 10, 13, 10);
      const proxy = http.createServer();
      proxy.on('connect', (_request, socket, head) => {
        socket.write(established);
        if (head.length > 0) socket.write(head);
        socket.pipe(socket);
      });
      proxy.listen(0, '127.0.0.1', () => parentPort.postMessage(proxy.address().port));
      parentPort.once('message', ({ port, request, payload }) => {
        const client = net.connect(port, '127.0.0.1', () => client.write(request + payload));
        let received = '';
        client.on('data', (chunk) => {
          received += chunk.toString('utf8');
          if (!received.includes(established + payload)) return;
          Atomics.store(forwarded, 0, 1);
          Atomics.notify(forwarded, 0);
          client.destroy();
        });
      });
    `, { eval: true, workerData: forwarded });
    cleanups.push(async () => { await peer.terminate(); });
    const proxyPort = await new Promise<number>((resolve, reject) => {
      peer.once('message', resolve);
      peer.once('error', reject);
    });
    const resolver = vi.fn(async () => `http://127.0.0.1:${proxyPort}`);
    const port = bridgePort(await ensureCliProxyBridge(resolver));
    const request = connectTo('api.anthropic.com:443');
    expect(await exchange(port, request, 'warm', 'warm')).toContain('warm');
    expect(resolver).toHaveBeenCalledTimes(1);

    peer.postMessage({ port, request, payload: 'during-stall' });
    expect(Atomics.wait(forwarded, 0, 0, 2_000)).not.toBe('timed-out');
    expect(Atomics.load(forwarded, 0)).toBe(1);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('解析器拒绝后，同端口同目标的下一条隧道仍可转发', async () => {
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const resolver = vi.fn(async () => `socks5://127.0.0.1:${stub.port}`)
      .mockRejectedValueOnce(new Error('resolver unavailable'));
    const port = bridgePort(await ensureCliProxyBridge(resolver));
    const request = connectTo('api.anthropic.com:443');

    expect(await exchange(port, request, '502 Bad Gateway')).toContain('502 Bad Gateway');
    expect(await exchange(port, request, 'recovered', 'recovered')).toContain('recovered');
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(stub.requests).toHaveLength(1);
  });

  it('无法确认的直连结果不会遮蔽同目标恢复后的代理出口', async () => {
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const resolver = vi.fn<() => Promise<string | null>>(async () => `socks5://127.0.0.1:${stub.port}`)
      .mockResolvedValueOnce(null);
    const port = bridgePort(await ensureCliProxyBridge(resolver));
    const request = connectTo(`127.0.0.1:${echoPort}`);

    expect(await exchange(port, request, 'direct', 'direct')).toContain('direct');
    expect(stub.requests).toHaveLength(0);
    expect(await exchange(port, request, 'recovered', 'recovered')).toContain('recovered');
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(stub.requests).toHaveLength(1);
  });

  it('缓存过期且主进程解析卡顿时复用上次有效出口（stale-while-revalidate），恢复后自动刷新', async () => {
    const echoPort = await startEchoServer();
    const first = await startStub({ tunnelToPort: echoPort });
    const second = await startStub({ tunnelToPort: echoPort });
    let releaseRefresh: ((value: string) => void) | null = null;
    let callCount = 0;
    const resolver = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return `socks5://127.0.0.1:${first.port}`;
      return await new Promise<string>((resolve) => {
        releaseRefresh = resolve;
      });
    });

    const url = await ensureCliProxyBridge(resolver, {
      routeCacheTtlMs: 40,
      resolveStaleWaitMs: 60,
    });

    expect(await exchange(bridgePort(url), connectTo('api.anthropic.com:443'), 'a', 'a')).toContain('a');
    expect(first.requests).toHaveLength(1);

    // real-wait: 路由 TTL 在真实 Worker 内计时，主线程假时钟不会让缓存过期。
    await new Promise((r) => setTimeout(r, 60));
    expect(await exchange(bridgePort(url), connectTo('api.anthropic.com:443'), 'b', 'b')).toContain('b');
    expect(first.requests).toHaveLength(2);
    expect(second.requests).toHaveLength(0);

    releaseRefresh!(`socks5://127.0.0.1:${second.port}`);
    expect(await exchange(bridgePort(url), connectTo('api.anthropic.com:443'), 'c', 'c')).toContain('c');
    expect(second.requests).toHaveLength(1);
  });

  it('首次冷查超时不拨号，同一目标获得代理裁决后恢复', async () => {
    const onDirectConnection = vi.fn((socket: Socket) => socket.pipe(socket));
    const targetPort = await listen(createServer(onDirectConnection));
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const route = Promise.withResolvers<string>();
    const resolver = vi.fn(() => route.promise);

    const url = await ensureCliProxyBridge(resolver, {
      resolveColdTimeoutMs: 60,
    });

    const request = connectTo(`127.0.0.1:${targetPort}`);
    expect(await exchange(bridgePort(url), request, '502 Bad Gateway')).toContain('502 Bad Gateway');
    expect(onDirectConnection).not.toHaveBeenCalled();
    expect(stub.requests).toHaveLength(0);

    route.resolve(`socks5://127.0.0.1:${stub.port}`);
    const next = await exchange(bridgePort(url), request, 'next', 'next');
    expect(next).toContain('next');
    expect(onDirectConnection).not.toHaveBeenCalled();
    expect(stub.requests).toEqual([expect.objectContaining({ host: '127.0.0.1', port: targetPort })]);
  });

  it('切换解析器后，旧解析器迟到的直连裁决不能建立隧道', async () => {
    const onDirectConnection = vi.fn((socket: Socket) => socket.pipe(socket));
    const targetPort = await listen(createServer(onDirectConnection));
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort });
    const oldResolutionStarted = Promise.withResolvers<void>();
    const oldRoute = Promise.withResolvers<null>();
    const url = await ensureCliProxyBridge(() => {
      oldResolutionStarted.resolve();
      return oldRoute.promise;
    });
    const port = bridgePort(url);
    const request = connectTo(`127.0.0.1:${targetPort}`);
    const oldTunnel = exchange(port, request, '502 Bad Gateway');
    await oldResolutionStarted.promise;

    expect(await ensureCliProxyBridge(() => `socks5://127.0.0.1:${stub.port}`)).toBe(url);
    oldRoute.resolve(null);
    expect(await oldTunnel).toContain('502 Bad Gateway');
    expect(await exchange(port, request, 'current', 'current')).toContain('current');
    expect(onDirectConnection).not.toHaveBeenCalled();
    expect(stub.requests).toHaveLength(1);
  });

  it('SOCKS5 用户名密码认证在 Worker 内正常握手转发', async () => {
    const echoPort = await startEchoServer();
    const stub = await startStub({ tunnelToPort: echoPort, requireAuth: true });
    const url = await ensureCliProxyBridge(async () => `socks5://u:p@127.0.0.1:${stub.port}`);
    const received = await exchange(bridgePort(url), connectTo('daily-cloudcode-pa.googleapis.com:443'), 'ok', 'ok');
    expect(received).toContain('HTTP/1.1 200 Connection Established');
    expect(received).toContain('ok');
    expect(stub.credentials).toEqual([{ username: 'u', password: 'p' }]);
    expect(stub.requests).toEqual([expect.objectContaining({ host: 'daily-cloudcode-pa.googleapis.com', port: 443 })]);
  });

  it.each(['http', 'socks5'])('本机 %s 代理端口拒绝连接后仅重新解析失败的目标', async (kind) => {
    const echoPort = await startEchoServer();
    const target = `127.0.0.1:${echoPort}`;
    const targetUrl = `https://${target}/`;
    const healthyTarget = 'healthy.test:443';
    const healthyTargetUrl = 'https://healthy.test/';
    const proxy = await startHttpConnectProxy(echoPort);
    const healthyRoute = `http://127.0.0.1:${proxy.port}`;
    let targetRoute = healthyRoute;
    const resolver = vi.fn((url: string) => url === targetUrl ? targetRoute : healthyRoute);
    const port = bridgePort(await ensureCliProxyBridge(resolver));
    targetRoute = `${kind}://127.0.0.1:${await closedLoopbackPort()}`;

    expect(await exchange(port, connectTo(healthyTarget), 'warm', 'warm')).toContain('warm');
    expect(await exchange(port, connectTo(target), '\r\n\r\n')).toContain('HTTP/1.1 502 Bad Gateway');
    expect(resolver.mock.calls).toEqual([[healthyTargetUrl], [targetUrl]]);

    targetRoute = healthyRoute;
    expect(await exchange(port, connectTo(target), 'recovered', 'recovered')).toContain('recovered');
    expect(await exchange(port, connectTo(healthyTarget), 'cached', 'cached')).toContain('cached');
    expect(resolver.mock.calls).toEqual([[healthyTargetUrl], [targetUrl], [targetUrl]]);
    expect(proxy.targets).toEqual([healthyTarget, target, healthyTarget]);
  });

  it('SOCKS5 代理拒绝目标连接时保留代理路由', async () => {
    const stub = await startStub({ replyCode: 0x05 });
    const resolveProxy = vi.fn(async () => `SOCKS5 127.0.0.1:${stub.port}`);
    const { resolveDesktopOutboundProxy } = useSystemProxyResolver(resolveProxy);
    const port = bridgePort(await ensureCliProxyBridge(resolveDesktopOutboundProxy));
    const request = connectTo('example.test:443');

    await exchange(port, request, '\r\n\r\n');
    await exchange(port, request, '\r\n\r\n');
    await expect(resolveDesktopOutboundProxy('https://example.test/')).resolves.toBe(`socks5://127.0.0.1:${stub.port}`);
    expect(stub.requests).toHaveLength(2);
    expect(resolveProxy).toHaveBeenCalledTimes(1);
  });

  it.each(['PROXY', 'SOCKS5'])('本机 %s 代理拒绝后在系统缓存过期前重新读取 PAC，仅刷新失败目标', async (kind) => {
    const echoPort = await startEchoServer();
    const targetUrl = `https://127.0.0.1:${echoPort}/`;
    const targetRequest = connectTo(`127.0.0.1:${echoPort}`);
    const otherUrl = 'https://healthy.test/';
    const otherRequest = connectTo('healthy.test:443');
    const proxy = await startHttpConnectProxy(echoPort);
    const healthyVerdict = `PROXY 127.0.0.1:${proxy.port}`;
    let targetVerdict = healthyVerdict;
    const resolveProxy = vi.fn(async (url: string) => url === targetUrl ? targetVerdict : healthyVerdict);
    const { resolveDesktopOutboundProxy } = useSystemProxyResolver(resolveProxy);
    const port = bridgePort(await ensureCliProxyBridge(resolveDesktopOutboundProxy));
    targetVerdict = `${kind} 127.0.0.1:${await closedLoopbackPort()}; DIRECT`;

    expect(await exchange(port, otherRequest, 'warm', 'warm')).toContain('warm');
    expect(await exchange(port, targetRequest, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(resolveProxy.mock.calls).toEqual([[otherUrl], [targetUrl]]);

    targetVerdict = healthyVerdict;
    expect(await exchange(port, targetRequest, 'recovered', 'recovered')).toContain('recovered');
    expect(await exchange(port, otherRequest, 'cached', 'cached')).toContain('cached');
    expect(resolveProxy.mock.calls).toEqual([[otherUrl], [targetUrl], [targetUrl]]);
    expect(proxy.targets).toEqual(['healthy.test:443', `127.0.0.1:${echoPort}`, 'healthy.test:443']);
  });

  it('旧 Worker 路由的拒绝不能清除同端口的新系统缓存', async () => {
    const echoPort = await startEchoServer();
    const oldProxy = await startHttpConnectProxy(echoPort);
    const newProxy = await startHttpConnectProxy(echoPort);
    const resolveProxy = vi.fn(async () => `PROXY 127.0.0.1:${oldProxy.port}`);
    const { resolveDesktopOutboundProxy, resetOutboundProxyResolverStateForTest } = useSystemProxyResolver(resolveProxy);
    const port = bridgePort(await ensureCliProxyBridge(resolveDesktopOutboundProxy));
    const request = connectTo('example.test:443');

    expect(await exchange(port, request, 'warm', 'warm')).toContain('warm');

    resetOutboundProxyResolverStateForTest();
    await expect(resolveDesktopOutboundProxy('https://example.test/')).resolves.toBe(`http://127.0.0.1:${oldProxy.port}`);
    await oldProxy.close();
    resolveProxy.mockResolvedValue(`PROXY 127.0.0.1:${newProxy.port}`);

    expect(await exchange(port, request, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(await exchange(port, request, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(resolveProxy).toHaveBeenCalledTimes(2);

    expect(await exchange(port, request, 'recovered', 'recovered')).toContain('recovered');
    expect(resolveProxy).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['lookup failure', async () => { throw new Error('PAC unavailable'); }],
    ['empty result', async () => ''],
    ['unsupported proxy', async () => 'HTTPS unsupported.test:443'],
    ['invalid proxy', async () => 'PROXY 127.0.0.1:99999; DIRECT'],
    ['invalid SOCKS5 proxy', async () => 'SOCKS5 127.0.0.1:99999; DIRECT'],
    ['invalid DIRECT', async () => 'DIRECT unexpected.test'],
  ])('本机代理拒绝后，PAC 返回 %s 时不拨目标端口', async (_name, resolveAgain) => {
    const directDial = vi.fn((socket: Socket) => socket.end());
    const targetPort = await listen(createServer(directDial));
    const resolveProxy = vi.fn(resolveAgain);
    const { resolveDesktopOutboundProxy } = useSystemProxyResolver(resolveProxy);
    const port = bridgePort(await ensureCliProxyBridge(resolveDesktopOutboundProxy));
    const request = connectTo(`127.0.0.1:${targetPort}`);
    resolveProxy.mockResolvedValueOnce(`PROXY 127.0.0.1:${await closedLoopbackPort()}`);

    expect(await exchange(port, request, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(await exchange(port, request, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(resolveProxy).toHaveBeenCalledTimes(2);
    expect(directDial).not.toHaveBeenCalled();
  });

  it('本机代理拒绝后，后续 PAC 明确返回 DIRECT 时按原路由直连', async () => {
    const echoPort = await startEchoServer();
    const resolveProxy = vi.fn(async () => 'DIRECT');
    const { resolveDesktopOutboundProxy } = useSystemProxyResolver(resolveProxy);
    const port = bridgePort(await ensureCliProxyBridge(resolveDesktopOutboundProxy));
    const request = connectTo(`127.0.0.1:${echoPort}`);
    resolveProxy.mockResolvedValueOnce(`PROXY 127.0.0.1:${await closedLoopbackPort()}`);

    expect(await exchange(port, request, '\r\n\r\n')).toContain('HTTP/1.1 502');
    expect(await exchange(port, request, 'direct', 'direct')).toContain('direct');
    expect(resolveProxy).toHaveBeenCalledTimes(2);
  });
});
