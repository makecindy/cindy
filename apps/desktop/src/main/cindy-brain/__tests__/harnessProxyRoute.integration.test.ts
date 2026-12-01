/*
 * 测试价值
 * - 生产入口与可观察结果：GhostNodeRuntimeBroker.spawnHarness 启动一个真实 Node 引擎子进程，环境来自
 *   createUtilityNodeWorkerProcess；子进程像 agy 一样按 HTTPS_PROXY／NO_PROXY 对本机 HTTPS 夹具发请求，
 *   出口由真实回环 CONNECT 桥（cli-proxy-bridge）和真实解析器核心（outboundProxyResolverCore）按目标决定。
 *   断言上游代理收到的 CONNECT 目标、走法与 HTTPS 响应。
 * - Bug／规则依据：#14456（macOS 从 Dock 启动、只开系统 HTTP 代理时 agy 直连超时）；Pi 的 #11537 同类修复。
 * - 现有覆盖缺口：nodeRuntimeBroker.test.ts 只看 fork 收到的环境；claudeCliProxyBridge.test.ts 只测桥本身。
 *   这里串起引擎进程 → 桥 → PAC 判定 → 上游代理 → TLS 夹具整条链，并对照修复前的接线。
 * - 最小失败输入：宿主没有代理变量、PAC 让 proxied.test 走代理；修复前引擎直连，被阻断的目标连接失败。
 * - tier：integration（真实子进程 + 回环 socket，按 §3.1 不放默认 unit）。
 * - 实测耗时：用例约 0.3–0.5 秒；单独运行 6–12 秒墙钟，主要是收集 broker 的依赖图（Windows 执行机）。
 *
 * 替身只有两处：Electron 的 utilityProcess.fork 换成 Node child_process（它在原样子进程模式下只恢复 argv、
 * 转发 stdio，与 Node Host 的 node-process.ts 同法）；Chromium 的 session.resolveProxy 换成固定的 PAC 答案。
 * `*.test` 主机名只在本进程与子进程内解析到 127.0.0.1，不改系统 DNS 或系统代理。
 */
import { spawn } from 'node:child_process';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createLoopbackCertificate,
  listenOnAvailableLoopbackPort,
} from '../../../../../../packages/anthropic-compat-proxy/src/test-loopback-server.js';
import { GHOST_NODE_CHILD_MODE_FLAG, type InstalledGhost } from '../../../shared/ghost';
import { closeCliProxyBridge } from '../../maker-host/cli-proxy-bridge.js';
import { createOutboundProxyResolver } from '../../maker-host/outboundProxyResolverCore.js';
import {
  createUtilityNodeWorkerProcess,
  GhostNodeRuntimeBroker,
  resolveDesktopHarnessHttpsProxy,
} from '../nodeRuntimeBroker.desktop';

const PROXY_KEYS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
const TARGETS = ['proxied.test', 'direct.test', 'bypass.test'];

/** An ACP CLI stand-in: proxies HTTPS per HTTPS_PROXY/NO_PROXY, like agy, and prints what happened. */
const ENGINE_SOURCE = String.raw`
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const config = JSON.parse(__CONFIG__);
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || '';
const noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').split(',')
  .map(entry => entry.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
const bypass = host => noProxy.some(entry => entry === '*' || host === entry || host.endsWith('.' + entry));
// Test DNS for direct connections: proxied.test is unreachable directly, like the reporter's network.
const directPort = host => host === 'proxied.test' ? config.blockedPort : config.port;
function open(host) {
  return new Promise((resolve, reject) => {
    if (!proxy || bypass(host)) {
      const socket = net.connect(directPort(host), '127.0.0.1', () => resolve({ socket, via: 'direct' }));
      socket.once('error', reject);
      return;
    }
    const url = new URL(proxy);
    const authority = host + ':' + config.port;
    const req = http.request({ host: url.hostname, port: url.port, method: 'CONNECT', path: authority,
      headers: { host: authority }, agent: false });
    req.once('connect', (res, socket) => res.statusCode === 200
      ? resolve({ socket, via: 'proxy' }) : reject(new Error('CONNECT ' + res.statusCode)));
    req.once('error', reject);
    req.end();
  });
}
async function get(host) {
  try {
    const { socket, via } = await open(host);
    const raw = await new Promise((resolve, reject) => {
      let data = '';
      const secure = tls.connect({ socket, servername: host, ca: config.ca }, () =>
        secure.write('GET / HTTP/1.1\r\nHost: ' + host + '\r\nConnection: close\r\n\r\n'));
      secure.setEncoding('utf8');
      secure.on('data', chunk => { data += chunk; });
      secure.once('end', () => resolve(data));
      secure.once('error', reject);
    });
    return { host, via, status: Number(raw.split(' ')[1]), body: raw.slice(raw.indexOf('\r\n\r\n') + 4) };
  } catch (error) {
    return { host, error: error.code || error.message };
  }
}
(async () => {
  const results = [];
  for (const host of config.targets) results.push(await get(host));
  const env = { HTTPS_PROXY: proxy || null, NO_PROXY: process.env.NO_PROXY || null,
    HTTP_PROXY: process.env.HTTP_PROXY || process.env.http_proxy || null };
  process.stdout.write(JSON.stringify({ env, results }) + '\n');
})();
`;

interface EngineReport {
  env: { HTTPS_PROXY: string | null; NO_PROXY: string | null; HTTP_PROXY: string | null };
  results: Array<{ host: string; via?: 'direct' | 'proxy'; status?: number; body?: string; error?: string }>;
}

/** utilityProcess.fork stand-in for raw child mode: same entry, args and environment, plain Node. */
function nodeFork(_workerEntry: string, forkArgs: string[], options: { env: NodeJS.ProcessEnv }) {
  const [entry, flag, ...args] = forkArgs;
  if (flag !== GHOST_NODE_CHILD_MODE_FLAG) throw new Error('task engines start in raw child mode');
  const child = spawn(process.execPath, [entry, ...args], {
    cwd: os.tmpdir(), env: options.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const events = new EventEmitter();
  const native = Object.assign(events, {
    stdout: child.stdout, stderr: child.stderr, postMessage: () => {}, kill: () => child.kill(),
  });
  Object.defineProperty(native, 'pid', { get: () => child.pid });
  child.once('spawn', () => { events.emit('spawn'); events.emit('message', { type: 'ready' }); });
  child.once('error', () => events.emit('error', 'spawn-failed', 'test engine'));
  child.once('exit', code => events.emit('exit', code));
  return native;
}

let root = '';
let fixturePort = 0;
let blockedPort = 0;
const upstream = { port: 0, targets: [] as string[] };
const servers: Array<http.Server | net.Server> = [];
const sockets = new Set<Socket>();
const originalLookup = dns.lookup;

async function listen(server: http.Server | net.Server): Promise<number> {
  servers.push(server);
  return listenOnAvailableLoopbackPort(server as http.Server);
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-harness-proxy-'));
  const { key, cert } = await createLoopbackCertificate(TARGETS);
  fixturePort = await listen(https.createServer({ key, cert }, (req, res) => res.end(String(req.headers.host))));
  const closed = net.createServer();
  blockedPort = await listenOnAvailableLoopbackPort(closed as unknown as http.Server);
  await new Promise<void>(resolve => closed.close(() => resolve()));
  // Upstream HTTP proxy chosen by the PAC answer: records each CONNECT target, tunnels to the fixture.
  const proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on('connect', (req, client: Socket) => {
    upstream.targets.push(req.url ?? '');
    const remote = net.connect(fixturePort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      remote.pipe(client);
      client.pipe(remote);
    });
    for (const socket of [client, remote]) {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => { client.destroy(); remote.destroy(); });
    }
  });
  upstream.port = await listen(proxy);
  await fs.mkdir(path.join(root, 'node'));
  await fs.writeFile(path.join(root, 'node', 'engine.cjs'), ENGINE_SOURCE.replace('__CONFIG__',
    JSON.stringify(JSON.stringify({ ca: cert, port: fixturePort, blockedPort, targets: TARGETS }))));
  // The bridge's DIRECT route resolves the fixture names in this process only.
  const lookup = ((host: string, options: unknown, callback?: unknown) => {
    const done = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
    const all = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    if (!host.endsWith('.test')) return (originalLookup as (...args: unknown[]) => void)(host, options, callback);
    return all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4);
  }) as typeof dns.lookup;
  dns.lookup = lookup;
});

afterAll(async () => {
  dns.lookup = originalLookup;
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  if (root) await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => { upstream.targets.length = 0; });
afterEach(() => closeCliProxyBridge());

function ghost(): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3, id: 'acp-ghost', name: 'ACP Ghost', version: '1.0.0', kind: 'chip', entry: 'main.js',
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', entries: ['node/engine.cjs'] },
      harnesses: [{ id: 'agy', name: 'Agy', protocol: 'acp', entry: 'node/engine.cjs' }],
    },
    dir: root,
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
    approvedHarnesses: ['agy'],
  } as InstalledGhost;
}

/** Starts the engine through spawnHarness with the given host environment and returns its report. */
async function runEngine(hostEnv: NodeJS.ProcessEnv, wiredLikeProduction: boolean): Promise<EngineReport> {
  const environment = process.env;
  const host: NodeJS.ProcessEnv = { ...environment };
  for (const key of PROXY_KEYS) delete host[key];
  process.env = { ...host, ...hostEnv };
  // Chromium's per-URL answer for a PAC that proxies only proxied.test.
  const resolveRoute = createOutboundProxyResolver({
    isAppReady: () => true,
    getProxySession: () => ({
      resolveProxy: async (url: string) => new URL(url).hostname === 'proxied.test'
        ? `PROXY 127.0.0.1:${upstream.port}` : 'DIRECT',
    }),
  }).resolveDesktopOutboundProxy;
  const broker = new GhostNodeRuntimeBroker({
    getGhost: () => ghost(),
    spawnProcess: () => { throw new Error('worker must not start'); },
    spawnChildProcess: (entry, cwd, id, args, inheritEnv, httpsProxy) =>
      createUtilityNodeWorkerProcess(entry, cwd, id, nodeFork as never, args, inheritEnv, httpsProxy),
    // Production wiring (cindy-brain/index.ts) supplies the route; the pre-fix broker had no such port.
    ...(wiredLikeProduction ? { resolveHarnessHttpsProxy: () => resolveDesktopHarnessHttpsProxy(resolveRoute) } : {}),
    log: { info: vi.fn(), warn: vi.fn() },
  });
  try {
    const proc = await broker.spawnHarness('acp-ghost', 'agy');
    let output = '';
    proc.stdout.on('data', (chunk: Buffer | string) => { output += String(chunk); });
    await new Promise<void>(resolve => proc.once('exit', () => resolve()));
    return JSON.parse(output) as EngineReport;
  } finally {
    broker.destroyAll();
    process.env = environment;
  }
}

describe('approved task engine HTTPS route (#14456)', () => {
  it('follows the host system proxy / PAC per destination and honours the host bypass list', async () => {
    const report = await runEngine({ NO_PROXY: 'bypass.test' }, true);

    expect(report.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(report.env.HTTP_PROXY).toBeNull();
    expect(report.env.NO_PROXY?.split(',')).toEqual(['bypass.test', 'localhost', '127.0.0.1', '::1']);
    expect(report.results).toEqual([
      // PAC → PROXY: the bridge tunnels through the upstream proxy to the requested destination.
      { host: 'proxied.test', via: 'proxy', status: 200, body: 'proxied.test' },
      // PAC → DIRECT: the engine still uses the bridge, which connects straight to the destination.
      { host: 'direct.test', via: 'proxy', status: 200, body: 'direct.test' },
      // Host NO_PROXY: the engine never touches the bridge.
      { host: 'bypass.test', via: 'direct', status: 200, body: 'bypass.test' },
    ]);
    expect(upstream.targets).toEqual([`proxied.test:${fixturePort}`]);
  });

  // Contrast only, not a regression guard: a broker without the route port (the pre-#14456
  // wiring) leaves the engine on the direct route, which this fixture blocks for proxied.test.
  it('control: without the route port the engine connects directly and the blocked destination fails', async () => {
    const report = await runEngine({ NO_PROXY: 'bypass.test' }, false);

    expect(report.env.HTTPS_PROXY).toBeNull();
    expect(report.results[0]).toEqual({ host: 'proxied.test', error: 'ECONNREFUSED' });
    expect(upstream.targets).toEqual([]);
  });

  it('keeps an explicit host proxy ahead of the system proxy / PAC', async () => {
    const explicit = `http://127.0.0.1:${upstream.port}`;
    const report = await runEngine({ HTTPS_PROXY: explicit, NO_PROXY: 'bypass.test' }, true);

    expect(report.env.HTTPS_PROXY).toBe(explicit);
    expect(report.results.map(result => [result.host, result.via, result.status])).toEqual([
      ['proxied.test', 'proxy', 200], ['direct.test', 'proxy', 200], ['bypass.test', 'direct', 200],
    ]);
    expect(upstream.targets).toEqual([`proxied.test:${fixturePort}`, `direct.test:${fixturePort}`]);
  });
});
