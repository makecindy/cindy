import { Worker } from 'node:worker_threads';
import { noteOwnLoopbackPort } from '../loopback-tunnel/ownLoopbackPorts.js';
import { trackMemoryWorker } from '../process-monitor/worker-memory.js';

import { parseOutboundProxyUrl } from '@cindy/anthropic-compat-proxy';

import { createLogger } from '../logger.js';
import type { CliProxyRoute } from './outboundProxyResolverCore.js';

const log = createLogger('cli-proxy-bridge');

const DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_ROUTE_CACHE_TTL_MS = 60_000;
const DEFAULT_RESOLVE_STALE_WAIT_MS = 1_500;
const DEFAULT_RESOLVE_COLD_TIMEOUT_MS = 2_500;
const CLOSE_GRACE_TIMEOUT_MS = 2_000;

export type CliProxyResolver = ((
  targetUrl: string,
) => string | null | undefined | Promise<string | null | undefined>) & {
  resolveCliProxyRoute?(targetUrl: string): Promise<CliProxyRoute>;
  invalidateCliProxyRoute?(targetUrl: string, cacheRevision: number): void;
};

export interface CliProxyBridgeOptions {
  upstreamConnectTimeoutMs?: number;
  routeCacheTtlMs?: number;
  resolveStaleWaitMs?: number;
  resolveColdTimeoutMs?: number;
}

type WorkerToMainMessage =
  | { type: 'listening'; port: number }
  | { type: 'start-error'; message: string }
  | { type: 'resolve'; id: number; targetUrl: string; epoch: number }
  | { type: 'invalidate-route'; targetUrl: string; epoch: number; cacheRevision: number }
  | { type: 'log'; level: 'info' | 'warn'; message: string; meta?: Record<string, unknown> };

type MainToWorkerMessage =
  | ({ type: 'resolve-result'; id: number; epoch: number; ok: true } & CliProxyRoute)
  | { type: 'resolve-result'; id: number; epoch: number; ok: false; error: string }
  | { type: 'reset-cache'; epoch: number }
  | { type: 'close' };

const BRIDGE_WORKER_SOURCE = `'use strict';
const http = require('node:http');
const net = require('node:net');
const { parentPort, workerData } = require('node:worker_threads');

const UPSTREAM_CONNECT_TIMEOUT_MS = workerData.upstreamConnectTimeoutMs;
const ROUTE_CACHE_TTL_MS = workerData.routeCacheTtlMs;
const RESOLVE_STALE_WAIT_MS = workerData.resolveStaleWaitMs;
const RESOLVE_COLD_TIMEOUT_MS = workerData.resolveColdTimeoutMs;
const CONNECT_ATTEMPT_TIMEOUT_MS = 2500;
const ROUTE_CACHE_MAX_ENTRIES = 512;

let currentEpoch = workerData.epoch || 0;
let nextResolveId = 1;
let closed = false;

const sockets = new Set();
const routeCache = new Map();
const inFlightResolves = new Map();
const pendingResolves = new Map();
const loopbackAddresses = new net.BlockList();
loopbackAddresses.addSubnet('127.0.0.0', 8);
loopbackAddresses.addAddress('::1', 'ipv6');

function postLog(level, message, meta) {
  try {
    parentPort.postMessage({ type: 'log', level, message, meta });
  } catch { /* parent closing */ }
}

function parseConnectAuthority(authority) {
  if (!authority) return null;
  let url;
  try {
    url = new URL('http://' + authority);
  } catch {
    return null;
  }
  const portMatch = /:(\\d+)$/.exec(authority);
  const port = Number(url.port || (portMatch ? portMatch[1] : ''));
  if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (url.pathname !== '/' || url.search || url.username || url.password) return null;
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  return { host, port };
}

function formatAuthority(host, port) {
  return host.includes(':') ? '[' + host + ']:' + port : host + ':' + port;
}

function targetUrlOf(host, port) {
  const hostPart = host.includes(':') ? '[' + host + ']' : host;
  return port === 443 ? 'https://' + hostPart + '/' : 'https://' + hostPart + ':' + port + '/';
}

function track(socket) {
  sockets.add(socket);
  socket.once('close', () => sockets.delete(socket));
}

function stripIpv6Brackets(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function ipv6ToBytes(address) {
  const bare = address.split('%')[0];
  const doubleColon = bare.indexOf('::');
  const headText = doubleColon === -1 ? bare : bare.slice(0, doubleColon);
  const tailText = doubleColon === -1 ? '' : bare.slice(doubleColon + 2);
  const toGroups = (text) => {
    if (!text) return [];
    const groups = [];
    for (const part of text.split(':')) {
      if (!part) return null;
      if (part.includes('.')) {
        if (!net.isIPv4(part)) return null;
        const octets = part.split('.').map(Number);
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const head = toGroups(headText);
  const tail = toGroups(tailText);
  if (!head || !tail) return null;
  const fill = 8 - head.length - tail.length;
  if (doubleColon === -1 ? fill !== 0 : fill < 0) return null;
  const groups = [...head, ...new Array(Math.max(fill, 0)).fill(0), ...tail];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  groups.forEach((group, i) => out.writeUInt16BE(group, i * 2));
  return out;
}

function encodeSocks5Destination(rawHost) {
  const host = stripIpv6Brackets(rawHost);
  if (net.isIPv4(host)) {
    return Buffer.concat([Buffer.of(0x01), Buffer.from(host.split('.').map(Number))]);
  }
  if (net.isIPv6(host)) {
    const bytes = ipv6ToBytes(host);
    return bytes ? Buffer.concat([Buffer.of(0x04), bytes]) : null;
  }
  const domain = Buffer.from(host, 'utf8');
  if (domain.length === 0 || domain.length > 255) return null;
  return Buffer.concat([Buffer.of(0x03, domain.length), domain]);
}

function socks5ReplyErrorText(rep) {
  switch (rep) {
    case 0x01: return 'general SOCKS server failure';
    case 0x02: return 'connection not allowed by ruleset';
    case 0x03: return 'network unreachable';
    case 0x04: return 'host unreachable';
    case 0x05: return 'connection refused';
    case 0x06: return 'TTL expired';
    case 0x07: return 'command not supported';
    case 0x08: return 'address type not supported';
    default: return 'unknown reply code 0x' + rep.toString(16).padStart(2, '0');
  }
}

function createSocketReader(socket) {
  let buffered = Buffer.alloc(0);
  let waiter = null;
  let terminalError = null;
  const settleIfReady = () => {
    if (!waiter || buffered.length < waiter.need) return;
    const { need, resolve } = waiter;
    waiter = null;
    resolve(buffered.subarray(0, need));
    buffered = buffered.subarray(need);
  };
  const onData = (chunk) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    settleIfReady();
  };
  socket.on('data', onData);
  return {
    read(n) {
      return new Promise((resolve, reject) => {
        if (terminalError) { reject(terminalError); return; }
        if (waiter) { reject(new Error('socks5: concurrent read')); return; }
        waiter = { need: n, resolve, reject };
        settleIfReady();
      });
    },
    fail(err) {
      if (!terminalError) terminalError = err;
      const pending = waiter;
      waiter = null;
      if (pending) pending.reject(err);
    },
    release() {
      socket.off('data', onData);
      if (buffered.length > 0 && !socket.destroyed) socket.unshift(buffered);
    },
  };
}

async function connectViaSocks5(proxy, destHost, destPort) {
  const authority = formatAuthority(destHost, destPort);
  const fail = (message, cause) => new Error('outbound proxy ' + proxy.url + ' ' + message, cause === undefined ? undefined : { cause });
  const destination = encodeSocks5Destination(destHost);
  if (!destination) throw fail('cannot encode destination ' + authority);

  const socket = net.connect({
    host: proxy.hostname,
    port: proxy.port,
    autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
  });
  socket.setNoDelay(true);
  const reader = createSocketReader(socket);

  const timer = setTimeout(() => {
    reader.fail(Object.assign(fail('CONNECT ' + authority + ' timed out'), { code: 'ETIMEDOUT' }));
    socket.destroy();
  }, UPSTREAM_CONNECT_TIMEOUT_MS);
  if (timer.unref) timer.unref();

  const onError = (err) => {
    reader.fail(fail('unreachable: ' + err.message, err));
  };
  const onClose = () => {
    reader.fail(fail('closed the connection during the SOCKS5 handshake'));
  };
  socket.on('error', onError);
  socket.on('close', onClose);

  try {
    const hasAuth = typeof proxy.username === 'string' && proxy.username.length > 0;
    const methods = hasAuth ? Buffer.of(0x00, 0x02) : Buffer.of(0x00);
    socket.write(Buffer.concat([Buffer.of(0x05, methods.length), methods]));

    const greeting = await reader.read(2);
    if (greeting[0] !== 0x05) throw fail('returned non-SOCKS5 version 0x' + greeting[0].toString(16));
    const method = greeting[1];
    if (method === 0xff) throw fail('rejected all authentication methods');
    if (method === 0x02) {
      if (!hasAuth) throw fail('requires username/password authentication');
      const userBuf = Buffer.from(proxy.username, 'utf8');
      const passBuf = Buffer.from(proxy.password || '', 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) throw fail('username or password exceeds 255 bytes');
      socket.write(Buffer.concat([Buffer.of(0x01, userBuf.length), userBuf, Buffer.of(passBuf.length), passBuf]));
      const authReply = await reader.read(2);
      if (authReply[0] !== 0x01 || authReply[1] !== 0x00) throw fail('rejected username/password authentication');
    } else if (method !== 0x00) {
      throw fail('selected unsupported authentication method 0x' + method.toString(16));
    }

    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(destPort, 0);
    socket.write(Buffer.concat([Buffer.of(0x05, 0x01, 0x00), destination, portBuf]));

    const head = await reader.read(4);
    if (head[0] !== 0x05) throw fail('returned non-SOCKS5 reply version 0x' + head[0].toString(16));
    if (head[1] !== 0x00) {
      const err = fail('CONNECT ' + authority + ' failed: ' + socks5ReplyErrorText(head[1]));
      if (head[1] === 0x05) err.code = 'ECONNREFUSED';
      throw err;
    }
    const atyp = head[3];
    let addrLen;
    if (atyp === 0x01) addrLen = 4;
    else if (atyp === 0x04) addrLen = 16;
    else if (atyp === 0x03) addrLen = (await reader.read(1))[0];
    else throw fail('returned unsupported bind address type 0x' + atyp.toString(16));
    await reader.read(addrLen + 2);

    clearTimeout(timer);
    socket.off('error', onError);
    socket.off('close', onClose);
    reader.release();
    return socket;
  } catch (err) {
    clearTimeout(timer);
    socket.off('error', onError);
    socket.off('close', onClose);
    reader.release();
    if (!socket.destroyed) socket.destroy();
    throw err;
  }
}

function connectDirect(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({
      host,
      port,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
    });
    socket.setNoDelay(true);
    const timer = setTimeout(() => {
      socket.destroy(Object.assign(new Error('connect ' + host + ':' + port + ' timed out'), { code: 'ETIMEDOUT' }));
    }, UPSTREAM_CONNECT_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', reject);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function connectViaHttpProxy(proxy, host, port) {
  const authority = formatAuthority(host, port);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers: {
        host: authority,
        ...(proxy.authHeader ? { 'proxy-authorization': proxy.authHeader } : {}),
      },
      agent: false,
      timeout: UPSTREAM_CONNECT_TIMEOUT_MS,
    });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error('outbound proxy ' + proxy.url + ' CONNECT ' + authority + ' failed: HTTP ' + res.statusCode));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once('timeout', () => {
      req.destroy(Object.assign(new Error('outbound proxy ' + proxy.url + ' CONNECT ' + authority + ' timed out'), { code: 'ETIMEDOUT' }));
    });
    req.once('error', reject);
    req.end();
  });
}

function requestResolveFromMain(targetUrl, epoch) {
  const existing = inFlightResolves.get(targetUrl);
  if (existing && existing.epoch === epoch) return existing.promise;
  const id = nextResolveId++;
  const promise = new Promise((resolve, reject) => {
    pendingResolves.set(id, { resolve, reject, epoch, targetUrl });
    try {
      parentPort.postMessage({ type: 'resolve', id, targetUrl, epoch });
    } catch (err) {
      pendingResolves.delete(id);
      reject(err);
    }
  });
  const entry = { epoch, promise };
  inFlightResolves.set(targetUrl, entry);
  const clearInFlight = () => {
    if (inFlightResolves.get(targetUrl) === entry) inFlightResolves.delete(targetUrl);
  };
  void promise.then(clearInFlight, clearInFlight);
  return promise;
}

async function resolveTarget(targetUrl) {
  const now = Date.now();
  const cached = routeCache.get(targetUrl);
  if (cached && cached.expiresAt > now) return cached.route;

  const epoch = currentEpoch;
  const refresh = requestResolveFromMain(targetUrl, epoch);
  const waitMs = cached ? RESOLVE_STALE_WAIT_MS : RESOLVE_COLD_TIMEOUT_MS;
  let timer;
  const timedOut = Symbol('timedOut');
  try {
    const result = await Promise.race([
      refresh,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timedOut), waitMs);
        if (timer.unref) timer.unref();
      }),
    ]);
    if (result !== timedOut) return result;
    if (cached) {
      postLog('warn', 'proxy route refresh timed out; reusing cached route', {
        targetUrl,
        waitMs,
      });
      return cached.route;
    }
    throw new Error('proxy route resolution timed out after ' + waitMs + 'ms');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isLoopbackConnectRefusal(error, proxyPort) {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof AggregateError) {
    return error.errors.length > 0 && error.errors.every((attempt) => isLoopbackConnectRefusal(attempt, proxyPort));
  }
  const { code, syscall, port, address } = error;
  if (code !== 'ECONNREFUSED' || syscall !== 'connect' || port !== proxyPort || typeof address !== 'string') return false;
  const family = net.isIP(address);
  return family !== 0 && loopbackAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

async function openUpstream(host, port) {
  const targetUrl = targetUrlOf(host, port);
  const route = await resolveTarget(targetUrl);
  const { proxy, cacheRevision } = route;
  if (!proxy) return connectDirect(host, port);

  const connectViaProxy = proxy.kind === 'socks5' ? connectViaSocks5 : connectViaHttpProxy;
  try {
    return await connectViaProxy(proxy, host, port);
  } catch (err) {
    if (routeCache.get(targetUrl)?.route === route && isLoopbackConnectRefusal(err?.cause ?? err, proxy.port)) {
      routeCache.delete(targetUrl);
      if (cacheRevision !== undefined) {
        parentPort.postMessage({ type: 'invalidate-route', targetUrl, epoch: currentEpoch, cacheRevision });
      }
    }
    throw err;
  }
}

function tunnelFailureStatus(err) {
  const code = err?.code ?? err?.cause?.code;
  if (code === 'ETIMEDOUT') return 'Bad Gateway - upstream connection timed out';
  if (code === 'ECONNREFUSED') return 'Bad Gateway - upstream connection refused';
  return 'Bad Gateway';
}

function handleConnect(req, client, head) {
  track(client);
  client.on('error', () => client.destroy());
  const target = parseConnectAuthority(req.url);
  if (!target) {
    client.end('HTTP/1.1 400 Bad Request\\r\\n\\r\\n');
    return;
  }
  openUpstream(target.host, target.port).then(
    (remote) => {
      track(remote);
      if (client.destroyed) {
        remote.destroy();
        return;
      }
      const closeBoth = () => {
        remote.destroy();
        client.destroy();
      };
      remote.on('error', closeBoth);
      client.on('error', closeBoth);
      remote.once('close', () => client.destroy());
      client.once('close', () => remote.destroy());
      client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
      if (head.length > 0) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    },
    (err) => {
      postLog('warn', 'proxy bridge tunnel failed', {
        target: formatAuthority(target.host, target.port),
        message: err instanceof Error ? err.message : String(err),
      });
      if (!client.destroyed) client.end('HTTP/1.1 502 ' + tunnelFailureStatus(err) + '\\r\\n\\r\\n');
    },
  );
}

const srv = http.createServer((_req, res) => {
  res.writeHead(405, { 'content-type': 'text/plain', connection: 'close' });
  res.end('CONNECT only\\n');
});
srv.on('connect', handleConnect);
srv.on('clientError', (_err, socket) => socket.destroy());

function rejectPendingResolves(message) {
  for (const pending of pendingResolves.values()) pending.reject(new Error(message));
  pendingResolves.clear();
  inFlightResolves.clear();
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'reset-cache') {
    if (typeof msg.epoch !== 'number' || msg.epoch <= currentEpoch) return;
    currentEpoch = msg.epoch;
    routeCache.clear();
    rejectPendingResolves('proxy route resolver changed');
    return;
  }
  if (msg.type === 'resolve-result') {
    const pending = pendingResolves.get(msg.id);
    if (!pending) return;
    pendingResolves.delete(msg.id);
    if (msg.ok) {
      const route = { proxy: msg.proxy, cacheRevision: msg.cacheRevision };
      if (msg.epoch === currentEpoch && ROUTE_CACHE_TTL_MS > 0) {
        if (route.proxy) {
          if (routeCache.size >= ROUTE_CACHE_MAX_ENTRIES) routeCache.clear();
          routeCache.set(pending.targetUrl, {
            route,
            expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
          });
        } else {
          routeCache.delete(pending.targetUrl);
        }
      }
      pending.resolve(route);
    } else {
      pending.reject(new Error(msg.error || 'route resolution failed'));
    }
    return;
  }
  if (msg.type === 'close') {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    rejectPendingResolves('proxy bridge closed');
    routeCache.clear();
    srv.close(() => {
      parentPort.close();
      process.exit(0);
    });
  }
});

srv.once('error', (err) => {
  parentPort.postMessage({ type: 'start-error', message: err instanceof Error ? err.message : String(err) });
  parentPort.close();
  process.exit(1);
});

srv.listen(0, '127.0.0.1', () => {
  srv.removeAllListeners('error');
  srv.on('error', (err) => postLog('warn', 'proxy bridge server error', { message: err.message }));
  const address = srv.address();
  if (!address || typeof address === 'string') {
    parentPort.postMessage({ type: 'start-error', message: 'proxy bridge has no port' });
    parentPort.close();
    process.exit(1);
    return;
  }
  srv.unref();
  parentPort.postMessage({ type: 'listening', port: address.port });
});
`;

let activeWorker: Worker | null = null;
let listening: Promise<string> | null = null;
let resolveRoute: CliProxyResolver | null = null;
let resolverEpoch = 0;

function postToWorker(w: Worker, message: MainToWorkerMessage): void {
  try {
    w.postMessage(message);
  } catch {
  }
}

function handleResolveRequest(w: Worker, id: number, targetUrl: string, epoch: number): void {
  const fn = resolveRoute;
  if (!fn || epoch !== resolverEpoch) {
    postToWorker(w, { type: 'resolve-result', id, epoch, ok: false, error: 'proxy route resolver is no longer current' });
    return;
  }
  Promise.resolve()
    .then(async (): Promise<CliProxyRoute> => {
      if (fn.resolveCliProxyRoute) return fn.resolveCliProxyRoute(targetUrl);
      return { proxy: parseOutboundProxyUrl(await fn(targetUrl)) };
    })
    .then(
      (route) => {
        if (activeWorker !== w) return;
        postToWorker(w, { type: 'resolve-result', id, epoch, ok: true, ...route });
      },
      (err: unknown) => {
        if (activeWorker !== w) return;
        postToWorker(w, {
          type: 'resolve-result',
          id,
          epoch,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
}

export function ensureCliProxyBridge(
  resolver: CliProxyResolver,
  options?: CliProxyBridgeOptions,
): Promise<string> {
  if (resolveRoute !== resolver) {
    resolveRoute = resolver;
    resolverEpoch += 1;
    if (activeWorker) {
      postToWorker(activeWorker, { type: 'reset-cache', epoch: resolverEpoch });
    }
  }
  if (listening) return listening;

  const w = new Worker(BRIDGE_WORKER_SOURCE, {
    name: 'cindy-cliProxy',
    eval: true,
    workerData: {
      upstreamConnectTimeoutMs: options?.upstreamConnectTimeoutMs ?? DEFAULT_UPSTREAM_CONNECT_TIMEOUT_MS,
      routeCacheTtlMs: options?.routeCacheTtlMs ?? DEFAULT_ROUTE_CACHE_TTL_MS,
      resolveStaleWaitMs: options?.resolveStaleWaitMs ?? DEFAULT_RESOLVE_STALE_WAIT_MS,
      resolveColdTimeoutMs: options?.resolveColdTimeoutMs ?? DEFAULT_RESOLVE_COLD_TIMEOUT_MS,
      epoch: resolverEpoch,
    },
  });
  trackMemoryWorker('cliProxy', w);
  w.unref();

  let settled = false;
  const pending = new Promise<string>((resolve, reject) => {
    const settleResolve = (url: string) => {
      if (settled) return;
      settled = true;
      resolve(url);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    w.on('message', (msg: WorkerToMainMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'listening') {
        log.info('proxy bridge listening', { port: msg.port });
        w.once('exit', noteOwnLoopbackPort(msg.port));
        settleResolve(`http://127.0.0.1:${msg.port}`);
        return;
      }
      if (msg.type === 'start-error') {
        settleReject(new Error(msg.message));
        return;
      }
      if (msg.type === 'resolve') {
        handleResolveRequest(w, msg.id, msg.targetUrl, msg.epoch);
        return;
      }
      if (msg.type === 'invalidate-route') {
        if (activeWorker === w && msg.epoch === resolverEpoch) {
          resolveRoute?.invalidateCliProxyRoute?.(msg.targetUrl, msg.cacheRevision);
        }
        return;
      }
      if (msg.type === 'log') {
        if (msg.level === 'info') log.info(msg.message, msg.meta);
        else log.warn(msg.message, msg.meta);
      }
    });

    w.on('error', (err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      log.warn('proxy bridge worker error', { message: error.message });
      settleReject(error);
    });

    w.on('exit', (code) => {
      if (activeWorker === w) {
        activeWorker = null;
        listening = null;
      }
      if (!settled) {
        settleReject(new Error(`proxy bridge worker exited with code ${code}`));
      }
    });
  });

  activeWorker = w;
  listening = pending;
  pending.catch((err: unknown) => {
    log.warn('proxy bridge failed to start', { message: err instanceof Error ? err.message : String(err) });
    if (listening === pending) {
      listening = null;
      if (activeWorker === w) activeWorker = null;
    }
  });
  return pending;
}

export function closeCliProxyBridge(): Promise<void> {
  const w = activeWorker;
  activeWorker = null;
  listening = null;
  resolveRoute = null;
  if (!w) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      void w.terminate().finally(finish);
    }, CLOSE_GRACE_TIMEOUT_MS);
    timer.unref?.();
    w.once('exit', finish);
    postToWorker(w, { type: 'close' });
  });
}
