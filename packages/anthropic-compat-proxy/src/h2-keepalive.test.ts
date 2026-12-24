import { fork, type Serializable } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Agent as HttpAgent, createServer as createHttpServer, request as httpRequest, type IncomingMessage } from 'node:http';
import http2, { type Http2SecureServer, type ServerHttp2Session, type ServerHttp2Stream } from 'node:http2';
import { createServer as createNetServer, connect as netConnect, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Gunzip, gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import selfsigned from 'selfsigned';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createAnthropicCompatProxy } from './server.js';
import { closeTestConnections, listenOnAvailableLoopbackPort } from './test-loopback-server.js';
import { H2KeepaliveClient } from './h2-keepalive-client.js';
import {
  buildSanitizedH2WorkerEnv,
  copyToStandaloneUint8Array,
  createChatSseDoneTracker,
  H2_KEEPALIVE_WORKER_ENV_KEY,
  sanitizeH2RequestHeaders,
  stripH2PseudoHeaders,
  type H2KeepaliveWorkerProcess,
} from './h2-keepalive-protocol.js';
import { createH2KeepaliveWorkerController } from './h2-keepalive-worker.js';
import type { ProxyHandle, ProxyLogger, RecoveryRule } from './types.js';

function ignoreTestError(): void {}

interface TestCertPair {
  key: string;
  cert: string;
}

interface CapturedLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  msg: string;
  ctx: Record<string, unknown>;
}

function createCaptureLogger(debugEnabled = false): { logger: ProxyLogger; logs: CapturedLog[] } {
  const logs: CapturedLog[] = [];
  const push = (level: CapturedLog['level']) => (msg: string, ctx?: Record<string, unknown>) => {
    logs.push({ level, msg, ctx: ctx ?? {} });
  };
  return {
    logs,
    logger: {
      debug: push('debug'),
      info: push('info'),
      warn: push('warn'),
      error: push('error'),
      isDebugEnabled: () => debugEnabled,
    },
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise<void>((resolve) => {
      // real-wait: poll real child OS PID exit after dispose/SIGKILL.
      setTimeout(resolve, 20);
    });
  }
  return !isProcessAlive(pid);
}

function postStreamRequest(
  baseUrl: string,
  reqPath: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
  options?: {
    pauseAfterFirstChunkMs?: number;
    cancelAfterFirstChunk?: boolean;
    onFirstChunk?: () => void;
    signal?: AbortSignal;
    agent?: HttpAgent;
  },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer; error?: Error }> {
  return new Promise((resolve) => {
    const u = new URL(reqPath, baseUrl);
    const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    const req = httpRequest({
      hostname: u.hostname,
      port: Number(u.port),
      path: `${u.pathname}${u.search}`,
      method: 'POST',
      agent: options?.agent,
      headers: {
        'content-type': 'application/json',
        'content-length': String(payload.length),
        ...headers,
      },
    });
    let settled = false;
    const finish = (result: { status: number; headers: IncomingMessage['headers']; body: Buffer; error?: Error }): void => {
      if (settled) return;
      settled = true;
      options?.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      req.destroy(new Error('client_aborted'));
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let sawFirst = false;
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        if (!sawFirst) {
          sawFirst = true;
          options?.onFirstChunk?.();
          if (options?.cancelAfterFirstChunk) {
            req.destroy(new Error('client_cancelled_after_first_chunk'));
            return;
          }
          if (options?.pauseAfterFirstChunkMs && options.pauseAfterFirstChunkMs > 0) {
            res.pause();
            // real-wait: simulate slow downstream reader to exercise backpressure.
            setTimeout(() => {
              if (!res.destroyed) res.resume();
            }, options.pauseAfterFirstChunkMs);
          }
        }
      });
      res.on('end', () => {
        finish({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
      });
      res.on('error', (err) => {
        finish({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), error: err });
      });
      res.on('aborted', () => {
        finish({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          error: new Error('response_aborted'),
        });
      });
    });
    req.on('error', (err) => {
      finish({ status: 0, headers: {}, body: Buffer.alloc(0), error: err });
    });
    req.end(payload);
  });
}

function listenAnyLoopbackServer(server: NetServer | Http2SecureServer): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('server failed to resolve listening port'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

async function startIdleDroppingConnectProxy(options: {
  idleTimeoutMs: number;
  startArmed?: boolean;
  expectedAuth?: string;
  redirectPort?: number;
  onConnect?: () => void;
  dropAfterConnectMs?: number;
  dropBidirectionalTrafficAfterMs?: number;
}): Promise<{
  port: number;
  connectCount: () => number;
  connectAuthHeaders: () => Array<string | undefined>;
  setBlackhole: (enabled: boolean) => void;
  armIdle: () => void;
  resetArmed: (armed: boolean) => void;
  close: () => Promise<void>;
}> {
  let connects = 0;
  let globalBlackhole = false;
  let idleArmed = options.startArmed ?? true;
  const openSockets = new Set<Duplex>();
  const idleResetters = new Set<() => void>();
  const seenConnectAuths: Array<string | undefined> = [];
  const server = createHttpServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    connects += 1;
    seenConnectAuths.push(typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined);
    options.onConnect?.();
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    if (options.expectedAuth && req.headers['proxy-authorization'] !== options.expectedAuth) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const [rawHost, rawPort] = (req.url ?? '').split(':');
    const host = options.redirectPort ? '127.0.0.1' : rawHost;
    const port = options.redirectPort ?? (Number(rawPort) || 443);
    const upstreamSocket = netConnect({ host, port });
    openSockets.add(upstreamSocket);
    upstreamSocket.once('close', () => openSockets.delete(upstreamSocket));

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let blackhole = false;
    const resetIdle = (): void => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (!idleArmed || options.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        clientSocket.destroy();
        upstreamSocket.destroy();
      }, options.idleTimeoutMs);
    };
    idleResetters.add(resetIdle);
    const cleanup = (): void => {
      idleResetters.delete(resetIdle);
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };

    upstreamSocket.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      resetIdle();
      if (head.length > 0) upstreamSocket.write(head);
      if (options.dropAfterConnectMs !== undefined) {
        const dropTimer = setTimeout(() => {
          clientSocket.destroy();
          upstreamSocket.destroy();
        }, options.dropAfterConnectMs);
        clientSocket.once('close', () => clearTimeout(dropTimer));
      }
      if (options.dropBidirectionalTrafficAfterMs !== undefined) {
        const stallTimer = setTimeout(() => {
          blackhole = true;
        }, options.dropBidirectionalTrafficAfterMs);
        clientSocket.once('close', () => clearTimeout(stallTimer));
      }
      clientSocket.on('data', (chunk) => {
        if (blackhole || globalBlackhole) return;
        resetIdle();
        if (!upstreamSocket.destroyed) upstreamSocket.write(chunk);
      });
      upstreamSocket.on('data', (chunk) => {
        if (blackhole || globalBlackhole) return;
        resetIdle();
        if (!clientSocket.destroyed) clientSocket.write(chunk);
      });
      clientSocket.once('end', () => upstreamSocket.end());
      upstreamSocket.once('end', () => clientSocket.end());
    });
    upstreamSocket.on('error', () => { cleanup(); clientSocket.destroy(); });
    clientSocket.on('error', () => { cleanup(); upstreamSocket.destroy(); });
    clientSocket.once('close', () => { cleanup(); upstreamSocket.destroy(); });
    upstreamSocket.once('close', () => { cleanup(); clientSocket.destroy(); });
  });

  const port = await listenOnAvailableLoopbackPort(server);
  return {
    port,
    connectCount: () => connects,
    connectAuthHeaders: () => [...seenConnectAuths],
    setBlackhole: (enabled: boolean) => { globalBlackhole = enabled; },
    armIdle: () => {
      idleArmed = true;
      for (const fn of idleResetters) fn();
    },
    resetArmed: (armed: boolean) => {
      idleArmed = armed;
      for (const fn of idleResetters) fn();
    },
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startIdleDroppingSocks5Proxy(options: {
  idleTimeoutMs: number;
  startArmed?: boolean;
  username?: string;
  password?: string;
  redirectPort?: number;
}): Promise<{
  port: number;
  connectCount: () => number;
  armIdle: () => void;
  resetArmed: (armed: boolean) => void;
  close: () => Promise<void>;
}> {
  let connects = 0;
  let idleArmed = options.startArmed ?? true;
  const openSockets = new Set<Socket>();
  const idleResetters = new Set<() => void>();
  const server = createNetServer((clientSocket) => {
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buffer = Buffer.alloc(0);
    let upstreamSocket: Socket | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const resetIdle = (): void => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (!idleArmed || options.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        clientSocket.destroy();
        upstreamSocket?.destroy();
      }, options.idleTimeoutMs);
    };
    idleResetters.add(resetIdle);
    const cleanup = (): void => {
      idleResetters.delete(resetIdle);
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };

    const consume = (): void => {
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const nMethods = buffer[1];
        if (buffer.length < 2 + nMethods) return;
        const methods = buffer.subarray(2, 2 + nMethods);
        buffer = buffer.subarray(2 + nMethods);
        if (options.username) {
          if (!methods.includes(0x02)) {
            clientSocket.end(Buffer.from([0x05, 0xff]));
            return;
          }
          clientSocket.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        } else {
          clientSocket.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        }
        consume();
        return;
      }
      if (stage === 'auth') {
        if (buffer.length < 2) return;
        const uLen = buffer[1];
        if (buffer.length < 3 + uLen) return;
        const user = buffer.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buffer[2 + uLen];
        if (buffer.length < 3 + uLen + pLen) return;
        const pass = buffer.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buffer = buffer.subarray(3 + uLen + pLen);
        if (user !== options.username || pass !== (options.password ?? '')) {
          clientSocket.end(Buffer.from([0x01, 0x01]));
          return;
        }
        clientSocket.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        consume();
        return;
      }
      if (stage === 'request') {
        if (buffer.length < 4) return;
        const atyp = buffer[3];
        let host = '';
        let offset = 4;
        if (atyp === 0x01) {
          if (buffer.length < 10) return;
          host = Array.from(buffer.subarray(4, 8)).join('.');
          offset = 8;
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          const len = buffer[4];
          if (buffer.length < 5 + len + 2) return;
          host = buffer.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else {
          clientSocket.destroy();
          return;
        }
        const port = options.redirectPort ?? buffer.readUInt16BE(offset);
        const targetHost = options.redirectPort ? '127.0.0.1' : host;
        const rest = buffer.subarray(offset + 2);
        buffer = Buffer.alloc(0);
        stage = 'tunnel';
        connects += 1;
        upstreamSocket = netConnect({ host: targetHost, port });
        openSockets.add(upstreamSocket);
        upstreamSocket.once('close', () => openSockets.delete(upstreamSocket!));
        upstreamSocket.once('connect', () => {
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          resetIdle();
          if (rest.length > 0) upstreamSocket!.write(rest);
          upstreamSocket!.on('data', (chunk) => {
            resetIdle();
            if (!clientSocket.destroyed) clientSocket.write(chunk);
          });
          upstreamSocket!.once('end', () => clientSocket.end());
        });
        upstreamSocket.on('error', () => { cleanup(); clientSocket.destroy(); });
        upstreamSocket.once('close', () => { cleanup(); clientSocket.destroy(); });
      }
    };

    clientSocket.on('data', (rawChunk) => {
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk;
      if (stage === 'tunnel') {
        resetIdle();
        if (upstreamSocket && !upstreamSocket.destroyed) upstreamSocket.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      consume();
    });
    clientSocket.on('error', () => { cleanup(); upstreamSocket?.destroy(); });
    clientSocket.once('close', () => { cleanup(); upstreamSocket?.destroy(); });
  });
  const port = await listenAnyLoopbackServer(server);
  return {
    port,
    connectCount: () => connects,
    armIdle: () => {
      idleArmed = true;
      for (const fn of idleResetters) fn();
    },
    resetArmed: (armed: boolean) => {
      idleArmed = armed;
      for (const fn of idleResetters) fn();
    },
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function buildLargeToolCallPayload(sizeBytes: number): { args: string; sha256: string; sseTail: string } {
  const args = 'A'.repeat(sizeBytes);
  const sha256 = createHash('sha256').update(args).digest('hex');
  const chunkEvent = `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: 'tool_calls' }],
  })}\n\n`;
  return { args, sha256, sseTail: `${chunkEvent}data: [DONE]\n\n` };
}

function extractToolArgsFromSse(raw: Buffer): { args: string; hasDone: boolean } {
  const text = raw.toString('utf8');
  let args = '';
  let hasDone = false;
  for (const block of text.split(/\r?\n\r?\n/)) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const val = line.slice(5).trim();
      if (val === '[DONE]') {
        hasDone = true;
        continue;
      }
      try {
        const parsed = JSON.parse(val) as { choices?: Array<{ delta?: { tool_calls?: Array<{ function?: { arguments?: string } }> } }> };
        const piece = parsed.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments;
        if (typeof piece === 'string') args += piece;
      } catch { ignoreTestError(); }
    }
  }
  return { args, hasDone };
}

describe('h2 keepalive isolated worker and proxy transport', () => {
  let certPair: TestCertPair;
  let bundleDir: string;
  let bundledWorkerCjs: string;
  let proxy: ProxyHandle | null = null;
  const cleanups: Array<() => Promise<void> | void> = [];
  const spawnedChildren: Array<{ pid?: number; kill: () => boolean | void }> = [];

  beforeAll(async () => {
    const generated = await selfsigned.generate(
      [{ name: 'commonName', value: 'api.business.githubcopilot.com' }],
      {
        keySize: 2048,
        algorithm: 'sha256',
        extensions: [
          { name: 'basicConstraints', cA: true },
          {
            name: 'subjectAltName',
            altNames: [
              { type: 2, value: 'api.business.githubcopilot.com' },
              { type: 2, value: 'localhost' },
              { type: 7, ip: '127.0.0.1' },
            ],
          },
        ],
      },
    );
    certPair = { key: generated.private, cert: generated.cert };
    bundleDir = mkdtempSync(path.join(tmpdir(), 'cindy-h2-worker-bundle-'));
    bundledWorkerCjs = path.join(bundleDir, 'copilot-h2-keepalive-worker.cjs');
    await esbuild.build({
      stdin: {
        contents: "import { startH2KeepaliveWorkerProcess } from './h2-keepalive-worker.js';\nstartH2KeepaliveWorkerProcess();\n",
        resolveDir: path.dirname(fileURLToPath(import.meta.url)),
        loader: 'ts',
      },
      outfile: bundledWorkerCjs,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
    });
  });

  afterAll(() => {
    if (bundleDir) rmSync(bundleDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    if (proxy) {
      await proxy.dispose();
      proxy = null;
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    for (const child of spawnedChildren.splice(0)) {
      if (child.pid && isProcessAlive(child.pid)) {
        try { child.kill(); } catch { ignoreTestError(); }
      }
    }
    await closeTestConnections();
  });

  const forkBundledWorker = (
    extraEnv?: Record<string, string>,
    onChild?: (child: H2KeepaliveWorkerProcess) => void,
  ): (() => H2KeepaliveWorkerProcess) => () => {
    const child = fork(bundledWorkerCjs, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      env: buildSanitizedH2WorkerEnv(process.env, { [H2_KEEPALIVE_WORKER_ENV_KEY]: '1', ...(extraEnv ?? {}) }),
    });
    const wrapper: H2KeepaliveWorkerProcess = {
      get pid() { return child.pid; },
      postMessage(message: unknown) { child.send(message as Serializable); },
      kill() { return child.kill(); },
      on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
        if (event === 'message') child.on('message', listener as (m: unknown) => void);
        else if (event === 'exit') child.on('exit', listener as (code: number | null, signal?: string | null) => void);
        else child.on('error', listener as (err: Error) => void);
        return child;
      },
    };
    spawnedChildren.push(wrapper);
    onChild?.(wrapper);
    return wrapper;
  };

  it('strictly detects standalone SSE data: [DONE] across chunk splits and rejects fake or truncated markers', () => {
    const ok = createChatSseDoneTracker();
    const raw = Buffer.from('\uFEFFdata: {"choices":[{"delta":{"content":"data: [DONE]\\n\\n"}}]}\r\n\r\nda', 'utf8');
    ok.push(raw);
    expect(ok.hasCompleteDoneEvent()).toBe(false);
    for (const ch of 'ta: [DONE]\r\n\r\n') {
      ok.push(Buffer.from(ch, 'utf8'));
    }
    ok.finish();
    expect(ok.hasCompleteDoneEvent()).toBe(true);

    for (const sample of [
      'data: {"choices":[{"delta":{"content":"data: [DONE]"}}]}\n\n',
      ': data: [DONE]\n\n',
      'event: ping\ndata: [DONE]\n\n',
      'data: [DONE] extra\n\n',
      'data: [DONE]\ndata: second\n\n',
      'data: [DONE]\n',
      'data: [DO',
    ]) {
      const tracker = createChatSseDoneTracker();
      tracker.push(Buffer.from(sample, 'utf8'));
      tracker.finish();
      expect(tracker.hasCompleteDoneEvent(), sample).toBe(false);
    }
  });

  it('sanitizes H2 headers, strips response pseudo-headers, and copies standalone Uint8Array slices', () => {
    const sanitized = sanitizeH2RequestHeaders({
      ':method': 'GET',
      Host: 'api.business.githubcopilot.com',
      Connection: 'keep-alive',
      'Proxy-Authorization': 'Basic c2VjcmV0',
      'Transfer-Encoding': 'chunked',
      'Accept-Encoding': 'gzip, br',
      'X-Cindy-Pi-Session-Token': 'secret-pi-token',
      'X-Cindy-Guest-Route': 'guest-secret',
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    }, 123);
    expect(sanitized).toEqual({
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
      'accept-encoding': 'identity',
      'content-length': '123',
    });

    const parsed = stripH2PseudoHeaders({
      ':status': 200,
      ':authority': 'ignored',
      'content-type': 'text/event-stream',
      'transfer-encoding': 'chunked',
    });
    expect(parsed).toEqual({ status: 200, headers: { 'content-type': 'text/event-stream' } });

    const big = Buffer.alloc(1024 * 1024, 0x42);
    const sub = big.subarray(128, 144);
    expect(sub.buffer.byteLength).toBe(1024 * 1024);
    const standalone = copyToStandaloneUint8Array(sub);
    expect(standalone.byteLength).toBe(16);
    expect(standalone.buffer.byteLength).toBe(16);
  });

  it('does not spawn worker when switch is off or request is outside strict Pi Copilot Business streaming scope', async () => {
    let forks = 0;
    const h2Server: Http2SecureServer = http2.createSecureServer({ key: certPair.key, cert: certPair.cert, allowHTTP1: true });
    h2Server.on('request', (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean };
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      routingTransform: (_body, ctx) => ({
        upstreamH2Keepalive: ctx.headers['x-tag-h2'] === '1',
      }),
      h2Keepalive: {
        forkWorker: () => {
          forks += 1;
          return forkBundledWorker()();
        },
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const rNonStream = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: false }), { 'x-tag-h2': '1' });
      expect(rNonStream.status).toBe(200);
      const rV1Path = await postStreamRequest(proxy.url, '/v1/chat/completions', JSON.stringify({ model: 'm', stream: true }), { 'x-tag-h2': '1' });
      expect(rV1Path.status).toBe(200);
      const rTrailingSlash = await postStreamRequest(proxy.url, '/chat/completions/', JSON.stringify({ model: 'm', stream: true }), { 'x-tag-h2': '1' });
      expect(rTrailingSlash.status).toBe(200);
      const rUntagged = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(rUntagged.status).toBe(200);
      expect(forks).toBe(0);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }

    await proxy.dispose();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: () => {
          forks += 1;
          return forkBundledWorker()();
        },
        tlsCaPemForTest: certPair.cert,
      },
    });
    const prevTls2 = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const rLoopbackBlocked = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(rLoopbackBlocked.status).toBe(200);
      expect(forks).toBe(0);
    } finally {
      if (prevTls2 === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls2;
    }
  });

  it('compares H1, H2 without PING, and H2 + PING under an idle-disconnecting HTTP CONNECT proxy for both pre-header and post-first-chunk silence', async () => {
    const payload = buildLargeToolCallPayload(40 * 1024);
    const seenHeaders: Array<Record<string, unknown>> = [];
    const seenProtocols: string[] = [];
    let silenceMode: 'pre_header' | 'post_first_chunk' = 'pre_header';
    let sessionPingCount = 0;
    let triggerPostFirstChunkSilence: (() => void) | null = null;
    let armIdleProxy: (() => void) | null = null;

    const h2Server: Http2SecureServer = http2.createSecureServer({
      key: certPair.key,
      cert: certPair.cert,
      allowHTTP1: true,
    });
    h2Server.on('session', (session) => {
      session.on('error', () => {});
      session.on('ping', () => { sessionPingCount += 1; });
    });
    h2Server.on('request', (req, res) => {
      seenHeaders.push({ ...req.headers });
      seenProtocols.push(req.httpVersion);
      req.resume();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const sendComplete = (): void => {
        if (res.destroyed || res.writableEnded) return;
        if (silenceMode === 'pre_header') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        }
        res.end(payload.sseTail);
      };
      const scheduleSilence = (): void => {
        armIdleProxy?.();
        // real-wait: simulate upstream silence window exceeding the proxy idle timeout.
        timer = setTimeout(sendComplete, 260);
      };
      if (silenceMode === 'post_first_chunk') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        triggerPostFirstChunkSilence = scheduleSilence;
      } else {
        scheduleSilence();
      }
      res.once('close', () => { if (timer) clearTimeout(timer); });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const idleProxy = await startIdleDroppingConnectProxy({
      idleTimeoutMs: 130,
      startArmed: false,
      redirectPort: upstreamPort,
      expectedAuth: `Basic ${Buffer.from('proxyuser:proxypass-secret').toString('base64')}`,
    });
    armIdleProxy = () => idleProxy.armIdle();
    cleanups.push(() => idleProxy.close());

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['pre_header', 'post_first_chunk'] as const) {
        silenceMode = mode;
        seenProtocols.length = 0;

        idleProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        let sawH1FirstChunk = false;
        const h1Proxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          resolveOutboundProxy: () => `http://proxyuser:proxypass-secret@127.0.0.1:${idleProxy.port}`,
        });
        try {
          const h1Res = await postStreamRequest(
            h1Proxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'gemini-4-neon', stream: true }),
            {},
            {
              onFirstChunk: () => {
                sawH1FirstChunk = true;
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          const h1Parsed = extractToolArgsFromSse(h1Res.body);
          expect(seenProtocols.at(-1)).toBe('1.1');
          if (mode === 'pre_header') {
            expect(h1Res.status).toBe(502);
          } else {
            expect(sawH1FirstChunk).toBe(true);
            expect(h1Res.body.toString('utf8')).toContain('assistant');
            expect(Boolean(h1Res.error) || !h1Parsed.hasDone).toBe(true);
          }
        } finally {
          await h1Proxy.dispose();
        }

        idleProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        let sawNoPingFirstChunk = false;
        const noPingLogs = createCaptureLogger();
        const noPingProxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          logger: noPingLogs.logger,
          resolveOutboundProxy: () => `http://proxyuser:proxypass-secret@127.0.0.1:${idleProxy.port}`,
          routingTransform: () => ({ upstreamH2Keepalive: true }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            pingIntervalMs: 0,
            tlsCaPemForTest: certPair.cert,
          },
        });
        try {
          const noPingRes = await postStreamRequest(
            noPingProxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'gemini-4-neon', stream: true }),
            {},
            {
              onFirstChunk: () => {
                sawNoPingFirstChunk = true;
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          const noPingParsed = extractToolArgsFromSse(noPingRes.body);
          expect(seenProtocols.at(-1)).toBe('2.0');
          if (mode === 'pre_header') {
            expect(noPingRes.status).toBe(502);
          } else {
            expect(sawNoPingFirstChunk).toBe(true);
            expect(noPingRes.body.toString('utf8')).toContain('assistant');
            expect(Boolean(noPingRes.error) || !noPingParsed.hasDone).toBe(true);
          }
          expect(noPingLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.alpn === 'h2')).toBe(true);
        } finally {
          await noPingProxy.dispose();
        }

        idleProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        sessionPingCount = 0;
        const pingLogs = createCaptureLogger(true);
        let workerPid: number | undefined;
        const pingProxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          logger: pingLogs.logger,
          debugDumpRequestBody: true,
          resolveOutboundProxy: () => `http://proxyuser:proxypass-secret@127.0.0.1:${idleProxy.port}`,
          routingTransform: () => ({
            upstreamH2Keepalive: true,
            headerOverride: { authorization: 'Bearer ghu_super_secret_token_value' },
            headerDelete: ['x-cindy-pi-session-token'],
          }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(undefined, (child) => { workerPid = child.pid; }),
            pingIntervalMs: 45,
            pingAckTimeoutMs: 250,
            tlsCaPemForTest: certPair.cert,
          },
        });
        try {
          const pingRes = await postStreamRequest(
            pingProxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'SECRET_PROMPT_BODY' }] }),
            { 'x-cindy-pi-session-token': 'internal-pi-secret' },
            {
              onFirstChunk: () => {
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          expect(seenProtocols.at(-1)).toBe('2.0');
          expect(pingRes.error).toBeUndefined();
          expect(pingRes.status).toBe(200);
          const parsed = extractToolArgsFromSse(pingRes.body);
          expect(parsed.hasDone).toBe(true);
          expect(createHash('sha256').update(parsed.args).digest('hex')).toBe(payload.sha256);

          const completedLog = pingLogs.logs.find((l) => l.msg === 'h2 keepalive upstream transport completed');
          expect(completedLog).toBeDefined();
          expect(completedLog!.ctx.alpn).toBe('h2');
          expect(completedLog!.ctx.doneSeen).toBe(true);
          expect(Number(completedLog!.ctx.pingSent)).toBeGreaterThanOrEqual(2);
          expect(Number(completedLog!.ctx.pingAck)).toBeGreaterThanOrEqual(2);
          expect(Number(completedLog!.ctx.maxSilenceMs)).toBeGreaterThanOrEqual(200);
          expect(completedLog!.ctx.transportCompletedCount).toBe(1);
          expect(completedLog!.ctx.transportAttemptedCount).toBe(1);

          const serializedLogs = JSON.stringify(pingLogs.logs);
          expect(serializedLogs).not.toContain('ghu_super_secret_token_value');
          expect(serializedLogs).not.toContain('proxypass-secret');
          expect(serializedLogs).not.toContain('SECRET_PROMPT_BODY');
          expect(serializedLogs).not.toContain('internal-pi-secret');

          const pingCountAtCompletion = sessionPingCount;
          await new Promise<void>((resolve) => {
            // real-wait: confirm no idle PING frames are emitted after stream completion.
            setTimeout(resolve, 120);
          });
          expect(sessionPingCount).toBe(pingCountAtCompletion);
        } finally {
          await pingProxy.dispose();
        }
        expect(workerPid).toBeTypeOf('number');
        expect(await waitForProcessExit(workerPid!)).toBe(true);
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }

    const lastUpstreamHeaders = seenHeaders[seenHeaders.length - 1];
    expect(lastUpstreamHeaders['x-cindy-pi-session-token']).toBeUndefined();
    expect(lastUpstreamHeaders['proxy-authorization']).toBeUndefined();
    expect(lastUpstreamHeaders['accept-encoding']).toBe('identity');
  });

  it('compares H1, H2 without PING, and H2 + PING over an idle-disconnecting SOCKS5 proxy for pre-header and post-first-chunk silence', async () => {
    const payload = buildLargeToolCallPayload(24 * 1024);
    let silenceMode: 'pre_header' | 'post_first_chunk' = 'pre_header';
    const seenProtocols: string[] = [];
    let triggerPostFirstChunkSilence: (() => void) | null = null;
    let armSocksIdle: (() => void) | null = null;
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert, allowHTTP1: true });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('request', (req, res) => {
      seenProtocols.push(req.httpVersion);
      req.resume();
      let timer: ReturnType<typeof setTimeout> | null = null;
      const sendComplete = (): void => {
        if (res.destroyed || res.writableEnded) return;
        if (silenceMode === 'pre_header') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        }
        res.end(payload.sseTail);
      };
      const scheduleSilence = (): void => {
        armSocksIdle?.();
        // real-wait: exceed SOCKS5 proxy idle cutoff while periodic H2 PINGs maintain tunnel liveness.
        timer = setTimeout(sendComplete, 260);
      };
      if (silenceMode === 'post_first_chunk') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        triggerPostFirstChunkSilence = scheduleSilence;
      } else {
        scheduleSilence();
      }
      res.once('close', () => { if (timer) clearTimeout(timer); });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const socksProxy = await startIdleDroppingSocks5Proxy({
      idleTimeoutMs: 120,
      startArmed: false,
      redirectPort: upstreamPort,
      username: 'socksuser',
      password: 'sockspass-secret-value',
    });
    armSocksIdle = () => socksProxy.armIdle();
    cleanups.push(() => socksProxy.close());

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['pre_header', 'post_first_chunk'] as const) {
        silenceMode = mode;
        seenProtocols.length = 0;

        socksProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        let sawH1FirstChunk = false;
        const h1Proxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          resolveOutboundProxy: () => `socks5://socksuser:sockspass-secret-value@127.0.0.1:${socksProxy.port}`,
        });
        try {
          const h1Res = await postStreamRequest(
            h1Proxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'm', stream: true }),
            {},
            {
              onFirstChunk: () => {
                sawH1FirstChunk = true;
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          expect(seenProtocols.at(-1)).toBe('1.1');
          if (mode === 'pre_header') {
            expect(h1Res.status).toBe(502);
          } else {
            expect(sawH1FirstChunk).toBe(true);
            expect(h1Res.body.toString('utf8')).toContain('assistant');
            expect(Boolean(h1Res.error) || !extractToolArgsFromSse(h1Res.body).hasDone).toBe(true);
          }
        } finally {
          await h1Proxy.dispose();
        }

        socksProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        let sawNoPingFirstChunk = false;
        const noPingProxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          resolveOutboundProxy: () => `socks5://socksuser:sockspass-secret-value@127.0.0.1:${socksProxy.port}`,
          routingTransform: () => ({ upstreamH2Keepalive: true }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            pingIntervalMs: 0,
            tlsCaPemForTest: certPair.cert,
          },
        });
        try {
          const noPingRes = await postStreamRequest(
            noPingProxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'm', stream: true }),
            {},
            {
              onFirstChunk: () => {
                sawNoPingFirstChunk = true;
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          expect(seenProtocols.at(-1)).toBe('2.0');
          if (mode === 'pre_header') {
            expect(noPingRes.status).toBe(502);
          } else {
            expect(sawNoPingFirstChunk).toBe(true);
            expect(noPingRes.body.toString('utf8')).toContain('assistant');
            expect(Boolean(noPingRes.error) || !extractToolArgsFromSse(noPingRes.body).hasDone).toBe(true);
          }
        } finally {
          await noPingProxy.dispose();
        }

        socksProxy.resetArmed(false);
        triggerPostFirstChunkSilence = null;
        const captured = createCaptureLogger();
        const pingProxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          logger: captured.logger,
          resolveOutboundProxy: () => `socks5://socksuser:sockspass-secret-value@127.0.0.1:${socksProxy.port}`,
          routingTransform: () => ({ upstreamH2Keepalive: true }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            pingIntervalMs: 40,
            pingAckTimeoutMs: 250,
            tlsCaPemForTest: certPair.cert,
          },
        });
        try {
          const res = await postStreamRequest(
            pingProxy.url,
            '/chat/completions',
            JSON.stringify({ model: 'm', stream: true }),
            {},
            {
              onFirstChunk: () => {
                if (mode === 'post_first_chunk') {
                  const trigger = triggerPostFirstChunkSilence;
                  triggerPostFirstChunkSilence = null;
                  trigger?.();
                }
              },
            },
          );
          expect(seenProtocols.at(-1)).toBe('2.0');
          expect(res.error).toBeUndefined();
          expect(res.status).toBe(200);
          const parsed = extractToolArgsFromSse(res.body);
          expect(parsed.hasDone).toBe(true);
          expect(createHash('sha256').update(parsed.args).digest('hex')).toBe(payload.sha256);
          expect(JSON.stringify(captured.logs)).not.toContain('sockspass-secret-value');
        } finally {
          await pingProxy.dispose();
        }
      }
      expect(socksProxy.connectCount()).toBe(6);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('falls back to HTTP/1.1 before sending when upstream negotiates only http/1.1 without duplicate requests', async () => {
    let upstreamHits = 0;
    const h1Server = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\r\n\r\n')) return;
        upstreamHits += 1;
        const sse = 'data: {"choices":[{"delta":{"content":"fallback-ok"}}]}\n\ndata: [DONE]\n\n';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
        );
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h1Server);
    cleanups.push(() => new Promise<void>((resolve) => h1Server.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const captured = createCaptureLogger(true);
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${upstreamPort}`,
        transformRequest: [],
        logger: captured.logger,
        debugDumpRequestBody: true,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });

      const res = await postStreamRequest(
        proxy.url,
        '/chat/completions',
        JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'NO_DUMP_ON_FALLBACK' }] }),
      );
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.body.toString('utf8')).toContain('fallback-ok');
      expect(upstreamHits).toBe(1);
      expect(captured.logs.some((l) => l.msg === 'h2 keepalive fallback to http/1.1' && l.ctx.fallbackFromH2 === true)).toBe(true);
      const fallbackDone = captured.logs.find((l) => l.msg === 'h2 keepalive fallback http/1.1 transport completed');
      expect(fallbackDone).toBeDefined();
      expect(fallbackDone!.ctx.transportAttemptedCount).toBe(1);
      expect(fallbackDone!.ctx.transportCompletedCount).toBe(1);
      expect(fallbackDone!.ctx.doneSeen).toBe(true);
      expect(JSON.stringify(captured.logs)).not.toContain('NO_DUMP_ON_FALLBACK');
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('re-checks dispatch gate after async ALPN prepare and aborts with 503 if authorization was revoked', async () => {
    let upstreamRequests = 0;
    let generationValid = true;
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('request', (_req, res) => {
      upstreamRequests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const connectProxy = await startIdleDroppingConnectProxy({
      idleTimeoutMs: 0,
      redirectPort: upstreamPort,
      onConnect: () => { generationValid = false; },
    });
    cleanups.push(() => connectProxy.close());

    proxy = await createAnthropicCompatProxy({
      upstream: 'https://api.business.githubcopilot.com',
      transformRequest: [],
      resolveOutboundProxy: () => `http://127.0.0.1:${connectProxy.port}`,
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        dispatchGenerationValid: () => generationValid,
      }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
      },
    });

    const res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(res.status).toBe(503);
    expect(upstreamRequests).toBe(0);
  });

  it('keeps 400 recovery retry locked to H2 with shared reqId and masks 4xx token echo in debug logs', async () => {
    const seenProtocols: string[] = [];
    let attempts = 0;
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert, allowHTTP1: true });
    h2Server.on('request', (req, res) => {
      attempts += 1;
      seenProtocols.push(req.httpVersion);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { bad_field?: boolean };
        if (parsed.bad_field) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unsupported bad_field echo ghu_4xx_echoed_secret' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const rule: RecoveryRule = {
      id: 'strip-bad-field',
      enabled: () => true,
      matches: (text) => text.includes('bad_field'),
      strip: (body) => {
        const obj = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        if (!('bad_field' in obj)) return null;
        delete obj.bad_field;
        return Buffer.from(JSON.stringify(obj), 'utf8');
      },
    };

    const captured = createCaptureLogger(true);
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      recoveryRules: [rule],
      logger: captured.logger,
      debugDumpRequestBody: true,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    const res = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true, bad_field: true }),
    );
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toContain('recovered');
    expect(attempts).toBe(2);
    expect(seenProtocols).toEqual(['2.0', '2.0']);

    const completed = captured.logs.find((l) => l.msg === 'h2 keepalive upstream transport completed' && l.ctx.status === 200);
    expect(completed).toBeDefined();
    expect(completed!.ctx.proxyRecoveryRetries).toBe(1);
    expect(completed!.ctx.proxyRecoveryRetryTotal).toBe(1);
    expect(JSON.stringify(captured.logs)).not.toContain('ghu_4xx_echoed_secret');
  });

  it('rejects truncated HTTP/2 SSE streams on RST CANCEL, RST NO_ERROR, and clean END_STREAM missing [DONE]', async () => {
    let scenario: 'rst_cancel' | 'rst_internal_error' | 'rst_no_error' | 'eof_no_done' | 'valid_done' = 'rst_cancel';
    const buildH2Frame = (type: number, flags: number, streamId: number, payload: Buffer = Buffer.alloc(0)): Buffer => {
      const header = Buffer.alloc(9);
      header[0] = (payload.length >>> 16) & 0xff;
      header[1] = (payload.length >>> 8) & 0xff;
      header[2] = payload.length & 0xff;
      header[3] = type;
      header[4] = flags;
      header.writeUInt32BE(streamId & 0x7fffffff, 5);
      return Buffer.concat([header, payload]);
    };
    const sse200HeaderBlock = Buffer.concat([
      Buffer.from([0x88, 0x0f, 0x10, 17]),
      Buffer.from('text/event-stream', 'ascii'),
    ]);
    const buildRstStreamFrame = (streamId: number, code: number): Buffer => {
      const payload = Buffer.alloc(4);
      payload.writeUInt32BE(code >>> 0, 0);
      return buildH2Frame(0x03, 0x00, streamId, payload);
    };
    const activeSockets = new Set<tls.TLSSocket>();
    const rawH2Server = tls.createServer({ key: certPair.key, cert: certPair.cert, ALPNProtocols: ['h2'] }, (sock) => {
      activeSockets.add(sock);
      sock.on('error', ignoreTestError);
      sock.on('close', () => { activeSockets.delete(sock); });
      let buf = Buffer.alloc(0);
      let prefaceStripped = false;
      const respondedStreams = new Set<number>();
      sock.write(buildH2Frame(0x04, 0x00, 0));
      sock.on('data', (chunk) => {
        const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        buf = Buffer.concat([buf, chunkBuf]);
        if (!prefaceStripped) {
          if (buf.length < 24) return;
          buf = buf.subarray(24);
          prefaceStripped = true;
        }
        while (buf.length >= 9) {
          const len = (buf[0] << 16) | (buf[1] << 8) | buf[2];
          const type = buf[3];
          const flags = buf[4];
          const sid = buf.readUInt32BE(5) & 0x7fffffff;
          if (buf.length < 9 + len) return;
          buf = buf.subarray(9 + len);
          if (type === 0x04 && (flags & 0x01) === 0) {
            sock.write(buildH2Frame(0x04, 0x01, 0));
          }
          if ((type === 0x01 || type === 0x00) && sid > 0 && (flags & 0x01) !== 0 && !respondedStreams.has(sid)) {
            respondedStreams.add(sid);
            const partialChunk = Buffer.from('data: {"choices":[{"delta":{"content":"partial data: [DONE]"}}]}\n\n', 'utf8');
            sock.write(buildH2Frame(0x01, 0x04, sid, sse200HeaderBlock));
            sock.write(buildH2Frame(0x00, 0x00, sid, partialChunk));
            if (scenario === 'rst_cancel') {
              sock.write(buildRstStreamFrame(sid, http2.constants.NGHTTP2_CANCEL));
            } else if (scenario === 'rst_internal_error') {
              sock.write(buildRstStreamFrame(sid, http2.constants.NGHTTP2_INTERNAL_ERROR));
            } else if (scenario === 'rst_no_error') {
              sock.write(buildRstStreamFrame(sid, http2.constants.NGHTTP2_NO_ERROR));
            } else if (scenario === 'eof_no_done') {
              sock.write(buildH2Frame(0x00, 0x01, sid, Buffer.from('data: {"choices":[{"delta":{"content":"still no terminal event"}}]}\n\n', 'utf8')));
            } else {
              sock.write(buildH2Frame(0x00, 0x00, sid, Buffer.from('data: [DO', 'utf8')));
              sock.write(buildH2Frame(0x00, 0x01, sid, Buffer.from('NE]\n\n', 'utf8')));
            }
          }
        }
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(rawH2Server);
    cleanups.push(() => new Promise<void>((resolve) => {
      for (const s of activeSockets) {
        try { s.destroy(); } catch { ignoreTestError(); }
      }
      rawH2Server.close(() => resolve());
    }));

    const captured = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      logger: captured.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    for (const bad of ['rst_cancel', 'rst_internal_error', 'rst_no_error', 'eof_no_done'] as const) {
      scenario = bad;
      const res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(res.error, bad).toBeDefined();
    }
    const rstCancelErrors = captured.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 1);
    expect(rstCancelErrors).toHaveLength(1);
    expect(rstCancelErrors[0].msg).toBe('h2 keepalive upstream transport failed');
    expect(rstCancelErrors[0].ctx.reason).toBe('h2_rst_stream');
    expect(rstCancelErrors[0].ctx.rstCode).toBe(http2.constants.NGHTTP2_CANCEL);

    const rstInternalErrors = captured.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 2);
    expect(rstInternalErrors).toHaveLength(1);
    expect(rstInternalErrors[0].msg).toBe('h2 keepalive upstream transport failed');
    expect(rstInternalErrors[0].ctx.reason).toBe('h2_rst_stream');
    expect(rstInternalErrors[0].ctx.rstCode).toBe(http2.constants.NGHTTP2_INTERNAL_ERROR);
    expect(rstInternalErrors[0].ctx.errorCode).toBe('ERR_HTTP2_STREAM_ERROR');

    const rstNoErrorErrors = captured.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 3);
    expect(rstNoErrorErrors).toHaveLength(1);
    expect(rstNoErrorErrors[0].msg).toBe('h2 keepalive upstream transport failed');
    expect(rstNoErrorErrors[0].ctx.reason).toBe('h2_truncated_missing_done');

    const eofNoDoneErrors = captured.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 4);
    expect(eofNoDoneErrors).toHaveLength(1);
    expect(eofNoDoneErrors[0].msg).toBe('h2 keepalive upstream transport failed');
    expect(eofNoDoneErrors[0].ctx.reason).toBe('h2_truncated_missing_done');

    scenario = 'valid_done';
    const okRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(okRes.error).toBeUndefined();
    expect(okRes.status).toBe(200);
    expect(okRes.body.toString('utf8')).toContain('data: [DONE]');
  });

  it('handles user cancel, worker SIGKILL without resend, GOAWAY, PING no-ACK, and per-stream inactivity timeout', async () => {
    let mode: 'hang_for_cancel' | 'hang_pre_header_kill' | 'hang_post_header_kill' | 'goaway_error' | 'goaway_drain' | 'inactivity_timeout' | 'ok' = 'hang_for_cancel';
    let upstreamHits = 0;
    let cancelObserved!: () => void;
    const cancelObservedPromise = new Promise<void>((r) => { cancelObserved = r; });
    let requestArrived!: () => void;
    let requestArrivedPromise = new Promise<void>((r) => { requestArrived = r; });

    let triggerGoawayError!: () => void;
    const goawayErrorGate = new Promise<void>((r) => { triggerGoawayError = r; });

    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      upstreamHits += 1;
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        requestArrived();
        if (mode === 'hang_for_cancel') {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          stream.once('close', () => cancelObserved());
          return;
        }
        if (mode === 'hang_pre_header_kill') {
          return;
        }
        if (mode === 'hang_post_header_kill') {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.write('data: {"choices":[{"delta":{"content":"before-crash"}}]}\n\n');
          return;
        }
        if (mode === 'goaway_error') {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.write('data: {"choices":[{"delta":{"content":"before-goaway"}}]}\n\n');
          void goawayErrorGate.then(() => {
            if (!stream.destroyed) {
              stream.session?.goaway(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM, 0);
            }
          });
          return;
        }
        if (mode === 'goaway_drain') {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.write('data: {"choices":[{"delta":{"content":"draining"}}]}\n\n');
          stream.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id ?? 1);
          stream.end('data: [DONE]\n\n');
          return;
        }
        if (mode === 'inactivity_timeout') {
          if (stream.destroyed || stream.closed) return;
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.write('data: {"choices":[{"delta":{"content":"stalled"}}]}\n\n');
          return;
        }
        if (stream.destroyed || stream.closed) return;
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        stream.end('data: {"choices":[{"delta":{"content":"recovered-after-crash"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    let currentChildPid: number | undefined;
    const captured = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      logger: captured.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(undefined, (child) => { currentChildPid = child.pid; }),
        pingIntervalMs: 35,
        pingAckTimeoutMs: 120,
        streamInactivityTimeoutMs: 180,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    mode = 'hang_for_cancel';
    const cancelRes = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      { cancelAfterFirstChunk: true },
    );
    expect(cancelRes.error).toBeDefined();
    await cancelObservedPromise;

    mode = 'hang_pre_header_kill';
    upstreamHits = 0;
    requestArrivedPromise = new Promise<void>((r) => { requestArrived = r; });
    const preKillPromise = postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    await requestArrivedPromise;
    expect(currentChildPid).toBeTypeOf('number');
    process.kill(currentChildPid!, 'SIGKILL');
    const preKillRes = await preKillPromise;
    expect(preKillRes.status).toBe(502);
    expect(upstreamHits).toBe(1);

    mode = 'hang_post_header_kill';
    upstreamHits = 0;
    const postKillRes = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      {
        onFirstChunk: () => {
          if (currentChildPid) process.kill(currentChildPid, 'SIGKILL');
        },
      },
    );
    expect(postKillRes.error).toBeDefined();
    expect(upstreamHits).toBe(1);

    mode = 'ok';
    const afterCrash = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(afterCrash.error).toBeUndefined();
    expect(afterCrash.status).toBe(200);
    expect(afterCrash.body.toString('utf8')).toContain('recovered-after-crash');

    mode = 'goaway_error';
    const goawayErrRes = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      { onFirstChunk: () => triggerGoawayError() },
    );
    expect(goawayErrRes.error).toBeDefined();
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_goaway')).toBe(true);

    mode = 'goaway_drain';
    const goawayDrainRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(goawayDrainRes.error).toBeUndefined();
    expect(goawayDrainRes.status).toBe(200);
    expect(goawayDrainRes.body.toString('utf8')).toContain('draining');

    mode = 'inactivity_timeout';
    const timeoutRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(timeoutRes.error).toBeDefined();
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_stream_inactivity_timeout')).toBe(true);

    await proxy.dispose();
    proxy = null;

    const blackholeProxy = await startIdleDroppingConnectProxy({
      idleTimeoutMs: 0,
      redirectPort: upstreamPort,
    });
    cleanups.push(() => blackholeProxy.close());

    const pingTimeoutLogs = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: 'https://api.business.githubcopilot.com',
      transformRequest: [],
      logger: pingTimeoutLogs.logger,
      resolveOutboundProxy: () => `http://127.0.0.1:${blackholeProxy.port}`,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        pingIntervalMs: 30,
        pingAckTimeoutMs: 90,
        streamInactivityTimeoutMs: 5000,
        tlsCaPemForTest: certPair.cert,
      },
    });
    mode = 'inactivity_timeout';
    const pingTimeoutRes = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      { onFirstChunk: () => blackholeProxy.setBlackhole(true) },
    );
    expect(pingTimeoutRes.error).toBeDefined();
    expect(pingTimeoutLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_ping_timeout')).toBe(true);
  });

  it('handles large upload backpressure, >256KiB headerless SSE gate without deadlock, and slow downstream reader', async () => {
    let serverMode: 'large_upload' | 'large_headerless_sse' | 'slow_consumer' = 'large_upload';
    let receivedUploadHash = '';
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      const reqChunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => reqChunks.push(c));
      stream.on('end', () => {
        const bodyBuf = Buffer.concat(reqChunks);
        receivedUploadHash = createHash('sha256').update(bodyBuf).digest('hex');
        if (serverMode === 'large_upload') {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
          stream.end('data: {"choices":[{"delta":{"content":"upload-ok"}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        if (serverMode === 'large_headerless_sse') {
          stream.respond({ ':status': 200 });
          const bigEvent = `data: ${JSON.stringify({ choices: [{ delta: { content: 'X'.repeat(320 * 1024) } }] })}\n\n`;
          stream.write(bigEvent);
          stream.end('data: [DONE]\n\n');
          return;
        }
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        for (let i = 0; i < 16; i += 1) {
          stream.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'S'.repeat(16 * 1024) } }] })}\n\n`);
        }
        stream.end('data: [DONE]\n\n');
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        uploadWindowBytes: 32 * 1024,
        uploadChunkBytes: 16 * 1024,
        rxWindowBytes: 64 * 1024,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    serverMode = 'large_upload';
    const largeBody = Buffer.from(JSON.stringify({ model: 'm', stream: true, pad: 'P'.repeat(512 * 1024) }), 'utf8');
    const uploadRes = await postStreamRequest(proxy.url, '/chat/completions', largeBody);
    expect(uploadRes.error).toBeUndefined();
    expect(uploadRes.status).toBe(200);
    expect(receivedUploadHash).toBe(createHash('sha256').update(largeBody).digest('hex'));

    serverMode = 'large_headerless_sse';
    const headerlessRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(headerlessRes.error).toBeUndefined();
    expect(headerlessRes.status).toBe(200);
    expect(headerlessRes.body.length).toBeGreaterThan(320 * 1024);
    expect(headerlessRes.body.toString('utf8')).toContain('data: [DONE]');

    serverMode = 'slow_consumer';
    const slowRes = await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      { pauseAfterFirstChunkMs: 80 },
    );
    expect(slowRes.error).toBeUndefined();
    expect(slowRes.status).toBe(200);
    expect(slowRes.body.length).toBeGreaterThan(256 * 1024);
    expect(slowRes.body.toString('utf8')).toContain('data: [DONE]');
  });

  it('supports Electron parentPort structured-clone envelope and exits bundled worker on parent disconnect and watchdog', async () => {
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      stream.resume();
      stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
      stream.end('data: {"choices":[{"delta":{"content":"electron-port-ok"}}]}\n\ndata: [DONE]\n\n');
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    let workerHandler: ((msg: unknown) => void) | null = null;
    let parentHandler: ((msg: unknown) => void) | null = null;
    let shutdownCalled = false;
    createH2KeepaliveWorkerController(
      {
        onMessage(handler) { workerHandler = handler; },
        postMessage(msg) { parentHandler?.(structuredClone(msg)); },
      },
      {
        onShutdown: () => { shutdownCalled = true; },
        parentWatchdogMs: 0,
      },
    );

    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: () => ({
          postMessage(msg) {
            queueMicrotask(() => workerHandler?.(structuredClone(msg)));
          },
          kill() { return true; },
          on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
            if (event === 'message') parentHandler = listener as (m: unknown) => void;
          },
        }),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    const res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(res.body.toString('utf8')).toContain('electron-port-ok');
    await proxy.dispose();
    proxy = null;
    expect(shutdownCalled).toBe(true);

    const orphanChild = fork(bundledWorkerCjs, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      env: buildSanitizedH2WorkerEnv(process.env, { [H2_KEEPALIVE_WORKER_ENV_KEY]: '1' }),
    });
    const orphanPid = orphanChild.pid!;
    const exited = new Promise<number | null>((resolve) => orphanChild.once('exit', (code) => resolve(code)));
    orphanChild.disconnect();
    expect(await exited).toBe(0);
    expect(await waitForProcessExit(orphanPid)).toBe(true);

    const watchdogChild = fork(bundledWorkerCjs, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      env: buildSanitizedH2WorkerEnv(process.env, { [H2_KEEPALIVE_WORKER_ENV_KEY]: '1' }),
    });
    const watchdogPid = watchdogChild.pid!;
    const watchdogExited = new Promise<number | null>((resolve) => watchdogChild.once('exit', (code) => resolve(code)));
    watchdogChild.send({ type: 'configure', parentPid: 99999999, parentWatchdogMs: 25 });
    expect(await watchdogExited).toBe(0);
    expect(await waitForProcessExit(watchdogPid)).toBe(true);
  });

  it('fails promptly with 502 on pre-header RST NO_ERROR and rejects headerless response-end in client without resend', async () => {
    let upstreamHits = 0;
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      upstreamHits += 1;
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        stream.close(http2.constants.NGHTTP2_NO_ERROR);
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const captured = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      logger: captured.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        streamInactivityTimeoutMs: 5000,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    const startedAt = Date.now();
    const res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(res.status).toBe(502);
    expect(upstreamHits).toBe(1);
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport completed')).toBe(false);
    const errors = captured.logs.filter((l) => l.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].ctx.reason).toBe('h2_stream_closed_before_headers');

    let parentMsgHandler: ((msg: unknown) => void) | null = null;
    const forgedLogs = createCaptureLogger();
    const client = new H2KeepaliveClient({
      forkWorker: () => ({
        postMessage(msg: unknown) {
          const m = msg as { type?: string; streamId?: number };
          if (m.type === 'prepare') {
            queueMicrotask(() => parentMsgHandler?.({ type: 'prepared', streamId: m.streamId, ok: true, fallback: false, alpn: 'h2', uploadWindowBytes: 65536 }));
          } else if (m.type === 'dispatch') {
            queueMicrotask(() => parentMsgHandler?.({
              type: 'response-end',
              streamId: m.streamId,
              closedAt: Date.now(),
              lastChunkAt: null,
              doneSeen: true,
              stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
            }));
          }
        },
        kill() { return true; },
        on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
          if (event === 'message') parentMsgHandler = listener as (msg: unknown) => void;
        },
      }),
    }, forgedLogs.logger);
    const prepared = await client.prepare({
      reqId: 99,
      hostname: '127.0.0.1',
      port: upstreamPort,
      outboundProxy: null,
      signal: new AbortController().signal,
    });
    expect(prepared.kind).toBe('h2');
    const req = prepared.kind === 'h2'
      ? prepared.dispatch({
          reqId: 99,
          method: 'POST',
          authority: '127.0.0.1',
          path: '/chat/completions',
          headers: {},
          body: Buffer.from('{}'),
          proxyRecoveryRetries: 0,
        })
      : null;
    const err = await new Promise<Error>((resolve) => {
      req!.on('error', resolve);
      req!.end();
    });
    expect(err.message).toContain('h2_stream_closed_before_headers');
    expect(forgedLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport completed')).toBe(false);
    await client.dispose();
  });

  it('handles failures between prepared and dispatch, parent prepare timeout, and post-prepared worker exit without hang or resend', async () => {
    let upstreamStreams = 0;
    let resolveGoawaySession!: (session: ServerHttp2Session) => void;
    const goawaySessionPromise = new Promise<ServerHttp2Session>((resolve) => {
      resolveGoawaySession = resolve;
    });
    const goawayServer = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    goawayServer.on('session', (session) => {
      session.on('error', () => {});
      resolveGoawaySession(session);
    });
    goawayServer.on('stream', (stream: ServerHttp2Stream) => {
      upstreamStreams += 1;
      stream.close(http2.constants.NGHTTP2_CANCEL);
    });
    const goawayPort = await listenAnyLoopbackServer(goawayServer);
    cleanups.push(() => new Promise<void>((resolve) => goawayServer.close(() => resolve())));

    const baseFork = forkBundledWorker();
    const goawayLogs = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${goawayPort}`,
      transformRequest: [],
      logger: goawayLogs.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        connectTimeoutMs: 5000,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
        forkWorker: () => {
          const inner = baseFork();
          let workerGoawayDelivered!: () => void;
          const workerGoawayPromise = new Promise<void>((resolve) => {
            workerGoawayDelivered = resolve;
          });
          return {
            get pid() { return inner.pid; },
            postMessage(msg: unknown) {
              if ((msg as { type?: string })?.type === 'dispatch') {
                void goawaySessionPromise.then((session) => {
                  if (!session.destroyed) {
                    session.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
                  }
                  return Promise.race([
                    workerGoawayPromise,
                    new Promise<void>((resolve) => {
                      // real-wait: fallback timer if worker GOAWAY notification is delayed.
                      setTimeout(resolve, 250);
                    }),
                  ]);
                }).then(() => {
                  inner.postMessage(msg);
                });
                return;
              }
              inner.postMessage(msg);
            },
            kill() { return inner.kill(); },
            on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
              if (event === 'message') {
                return inner.on('message', (raw: unknown) => {
                  const m = raw as { type?: string; ok?: boolean; code?: string };
                  if (m?.type === 'prepared' && m.ok === false && m.code === 'h2_goaway') {
                    workerGoawayDelivered();
                  }
                  (listener as (msg: unknown) => void)(raw);
                });
              }
              return inner.on(event as 'exit', listener as (code: number | null) => void);
            },
          };
        },
      },
    });

    const t0 = Date.now();
    const goawayRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(goawayRes.status).toBe(502);
    expect(upstreamStreams).toBe(0);
    expect(goawayLogs.logs.some((l) => l.level === 'error' && l.ctx.reason === 'h2_goaway')).toBe(true);
    await proxy.dispose();
    proxy = null;

    const silentLogs = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${goawayPort}`,
      transformRequest: [],
      logger: silentLogs.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        connectTimeoutMs: 120,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
        forkWorker: () => ({
          postMessage() {},
          kill() { return true; },
          on() {},
        }),
      },
    });
    const t1 = Date.now();
    const silentRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(Date.now() - t1).toBeLessThan(800);
    expect(silentRes.status).toBe(502);
    expect(silentLogs.logs.some((l) => l.msg === 'h2 keepalive upstream prepare failed' && l.ctx.reason === 'connect_timeout')).toBe(true);
    await proxy.dispose();
    proxy = null;

    let exitCb: ((code: number | null) => void) | null = null;
    let msgCb: ((msg: unknown) => void) | null = null;
    const postPreparedExitLogs = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${goawayPort}`,
      transformRequest: [],
      logger: postPreparedExitLogs.logger,
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      revalidateBeforeDispatch: () => {
        exitCb?.(1);
        return null;
      },
      h2Keepalive: {
        connectTimeoutMs: 300,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
        forkWorker: () => ({
          postMessage(msg: unknown) {
            const m = msg as { type?: string; streamId?: number };
            if (m.type === 'prepare') {
              queueMicrotask(() => msgCb?.({ type: 'prepared', streamId: m.streamId, ok: true, fallback: false, alpn: 'h2', uploadWindowBytes: 65536 }));
            }
          },
          kill() { return true; },
          on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
            if (event === 'message') msgCb = listener as (msg: unknown) => void;
            if (event === 'exit') exitCb = listener as (code: number | null) => void;
          },
        }),
      },
    });
    const exitRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(exitRes.status).toBe(502);
    expect(postPreparedExitLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_worker_exited')).toBe(true);
  });

  it('strips inbound Proxy-Authorization on H1 fallback and 400 recovery while CONNECT proxy receives configured credentials', async () => {
    const originAuthHeaders: Array<string | undefined> = [];
    let attempt = 0;
    const h1Server = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let raw = '';
      socket.on('data', (chunk) => {
        raw += chunk.toString('utf8');
        const sep = raw.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headerBlock = raw.slice(0, sep);
        const contentLenMatch = /content-length:\s*(\d+)/i.exec(headerBlock);
        const expectedBody = contentLenMatch ? Number(contentLenMatch[1]) : 0;
        const body = raw.slice(sep + 4);
        if (Buffer.byteLength(body, 'utf8') < expectedBody) return;
        attempt += 1;
        const proxyAuthLine = headerBlock.split('\r\n').find((line) => line.toLowerCase().startsWith('proxy-authorization:'));
        originAuthHeaders.push(proxyAuthLine);
        if (attempt === 1) {
          const errJson = JSON.stringify({ error: { message: 'bad_field' } });
          socket.end(`HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(errJson)}\r\nConnection: close\r\n\r\n${errJson}`);
          return;
        }
        const sse = 'data: {"choices":[{"delta":{"content":"clean-h1"}}]}\n\ndata: [DONE]\n\n';
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`);
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h1Server);
    cleanups.push(() => new Promise<void>((resolve) => h1Server.close(() => resolve())));

    const expectedConnectAuth = `Basic ${Buffer.from('outbounduser:outboundpass').toString('base64')}`;
    const connectProxy = await startIdleDroppingConnectProxy({
      idleTimeoutMs: 0,
      redirectPort: upstreamPort,
      expectedAuth: expectedConnectAuth,
    });
    cleanups.push(() => connectProxy.close());

    const rule: RecoveryRule = {
      id: 'strip-bad-field-h1',
      enabled: () => true,
      matches: (text) => text.includes('bad_field'),
      strip: (body) => {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        if (!('bad_field' in parsed)) return null;
        delete parsed.bad_field;
        return Buffer.from(JSON.stringify(parsed), 'utf8');
      },
    };

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      proxy = await createAnthropicCompatProxy({
        upstream: 'https://api.business.githubcopilot.com',
        transformRequest: [],
        recoveryRules: [rule],
        resolveOutboundProxy: () => `http://outbounduser:outboundpass@127.0.0.1:${connectProxy.port}`,
        routingTransform: () => ({
          upstreamH2Keepalive: true,
          headerOverride: { 'Proxy-Authorization': 'Basic b3ZlcnJpZGVfc2VjcmV0' },
        }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
        },
      });

      const res = await postStreamRequest(
        proxy.url,
        '/chat/completions',
        JSON.stringify({ model: 'm', stream: true, bad_field: true }),
        { 'Proxy-Authorization': 'Basic aW5ib3VuZF9zZWNyZXQ=' },
      );
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(200);
      expect(res.body.toString('utf8')).toContain('clean-h1');
      expect(attempt).toBe(2);
      expect(originAuthHeaders).toEqual([undefined, undefined]);
      expect(connectProxy.connectAuthHeaders().length).toBeGreaterThanOrEqual(2);
      for (const seen of connectProxy.connectAuthHeaders()) {
        expect(seen).toBe(expectedConnectAuth);
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('redacts 401 error.type, inbound query tokens, and upstream baseQuery on matched H2 and H1 fallback while leaving stream:false logs unchanged', async () => {
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 401, 'content-type': 'application/json' });
        stream.end(JSON.stringify({
          error: { type: 'SECRET_401_ERROR_TYPE_TOKEN', message: 'SECRET_401_BODY_TOKEN' },
        }));
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const h1Server = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\r\n\r\n')) return;
        const body = JSON.stringify({
          error: { type: 'SECRET_H1_401_TYPE', message: 'SECRET_H1_401_BODY' },
        });
        socket.end(`HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Server);
    cleanups.push(() => new Promise<void>((resolve) => h1Server.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const h2Logs = createCaptureLogger(true);
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h2Port}`,
        transformRequest: [(body) => ({ ...(body as Record<string, unknown>), touched: true })],
        logger: h2Logs.logger,
        debugDumpRequestBody: true,
        routingTransform: () => ({
          upstreamOverride: `https://127.0.0.1:${h2Port}?api-key=SECRET_BASE_QUERY_TOKEN`,
          upstreamH2Keepalive: true,
        }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const r401 = await postStreamRequest(
        proxy.url,
        '/chat/completions?key=SECRET_QUERY_TOKEN_1',
        JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'SECRET_REQ_BODY_1' }] }),
      );
      expect(r401.status).toBe(401);
      const serializedH2 = JSON.stringify(h2Logs.logs);
      expect(serializedH2).not.toContain('SECRET_401_ERROR_TYPE_TOKEN');
      expect(serializedH2).not.toContain('SECRET_401_BODY_TOKEN');
      expect(serializedH2).not.toContain('SECRET_QUERY_TOKEN_1');
      expect(serializedH2).not.toContain('SECRET_BASE_QUERY_TOKEN');
      expect(serializedH2).not.toContain('SECRET_REQ_BODY_1');

      const nonStreamOnLogs = createCaptureLogger(true);
      const nonStreamOffLogs = createCaptureLogger(true);
      const nonStreamOn = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: nonStreamOnLogs.logger,
        debugDumpRequestBody: true,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const nonStreamOff = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: nonStreamOffLogs.logger,
        debugDumpRequestBody: true,
      });
      try {
        await postStreamRequest(
          nonStreamOn.url,
          '/chat/completions',
          JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'NON_STREAM_PARITY_BODY' }] }),
        );
        await postStreamRequest(
          nonStreamOff.url,
          '/chat/completions',
          JSON.stringify({ model: 'm', stream: false, messages: [{ role: 'user', content: 'NON_STREAM_PARITY_BODY' }] }),
        );
        const inboundOn = nonStreamOnLogs.logs.find((l) => l.msg === '▶ inbound request from client');
        const inboundOff = nonStreamOffLogs.logs.find((l) => l.msg === '▶ inbound request from client');
        expect(inboundOn?.ctx.body).toEqual(inboundOff?.ctx.body);
        expect(String(inboundOn?.ctx.body)).toContain('NON_STREAM_PARITY_BODY');
      } finally {
        await nonStreamOn.dispose();
        await nonStreamOff.dispose();
      }
      await proxy.dispose();
      proxy = null;

      const h1Logs = createCaptureLogger(true);
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: h1Logs.logger,
        debugDumpRequestBody: true,
        routingTransform: () => ({
          upstreamOverride: `https://127.0.0.1:${h1Port}?api-key=SECRET_H1_BASE_QUERY`,
          upstreamH2Keepalive: true,
        }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const rH1 = await postStreamRequest(
        proxy.url,
        '/chat/completions?key=SECRET_H1_QUERY_TOKEN',
        JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'SECRET_H1_REQ_BODY' }] }),
      );
      expect(rH1.status).toBe(401);
      const serializedH1 = JSON.stringify(h1Logs.logs);
      expect(serializedH1).not.toContain('SECRET_H1_401_TYPE');
      expect(serializedH1).not.toContain('SECRET_H1_401_BODY');
      expect(serializedH1).not.toContain('SECRET_H1_QUERY_TOKEN');
      expect(serializedH1).not.toContain('SECRET_H1_BASE_QUERY');
      expect(serializedH1).not.toContain('SECRET_H1_REQ_BODY');
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('prevents false completion on data: [DONE] extra + early cancel and H1 fallback EOF without [DONE], while preserving real [DONE] early close', async () => {
    let h2Mode: 'fake_done_extra' | 'real_done_open' = 'fake_done_extra';
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        if (h2Mode === 'fake_done_extra') {
          stream.write('data: [DONE] extra\n\n');
        } else {
          stream.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
        }
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const observerEnds: number[] = [];
    const lifecycleCompletions: number[] = [];
    const lifecycleFailures: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${h2Port}`,
      transformRequest: [],
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onComplete: (status) => { lifecycleCompletions.push(status); },
          onFailure: (failure) => { lifecycleFailures.push(failure); },
        },
      }),
      responseObserver: () => ({
        onEnd: () => { observerEnds.push(1); },
      }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    h2Mode = 'fake_done_extra';
    await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }), {}, { cancelAfterFirstChunk: true });
    await new Promise<void>((r) => {
      // real-wait: allow async close callbacks to settle before asserting lifecycle counts.
      setTimeout(r, 60);
    });
    expect(observerEnds).toHaveLength(0);
    expect(lifecycleCompletions).toHaveLength(0);
    expect(lifecycleFailures).toContain('client-aborted');

    h2Mode = 'real_done_open';
    await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }), {}, { cancelAfterFirstChunk: true });
    await new Promise<void>((r) => {
      // real-wait: allow async close callbacks to settle before asserting real [DONE] completion.
      setTimeout(r, 60);
    });
    expect(observerEnds).toHaveLength(1);
    expect(lifecycleCompletions).toEqual([200]);
    await proxy.dispose();
    proxy = null;

    let h1Scenario: 'eof_missing_done' | 'pre_header_drop' = 'eof_missing_done';
    const h1Server = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!buf.includes('\r\n\r\n')) return;
        if (h1Scenario === 'pre_header_drop') {
          // real-wait: create measurable pre-header silence before abrupt H1 disconnect.
          setTimeout(() => socket.destroy(), 80);
          return;
        }
        const sse = 'data: {"choices":[{"delta":{"content":"truncated-no-done"}}]}\n\n';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${Buffer.byteLength(sse).toString(16)}\r\n${sse}\r\n0\r\n\r\n`,
        );
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Server);
    cleanups.push(() => new Promise<void>((resolve) => h1Server.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const h1Logs = createCaptureLogger();
      const h1ObserverEnds: number[] = [];
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: h1Logs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        responseObserver: () => ({
          onEnd: () => { h1ObserverEnds.push(1); },
        }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });

      h1Scenario = 'eof_missing_done';
      const truncRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(truncRes.error).toBeDefined();
      expect(h1ObserverEnds).toHaveLength(0);
      expect(h1Logs.logs.some((l) => l.msg === 'h2 keepalive fallback http/1.1 transport completed')).toBe(false);
      const truncErrs = h1Logs.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 1);
      expect(truncErrs).toHaveLength(1);
      expect(truncErrs[0].msg).toBe('h2 keepalive fallback http/1.1 transport failed');
      expect(truncErrs[0].ctx.reason).toBe('h2_truncated_missing_done');
      expect(truncErrs[0].ctx.transportAttemptedCount).toBe(1);
      expect(truncErrs[0].ctx.transportCompletedCount).toBe(0);

      h1Scenario = 'pre_header_drop';
      const dropRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(dropRes.status).toBe(502);
      const dropErrs = h1Logs.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 2);
      expect(dropErrs).toHaveLength(1);
      expect(dropErrs[0].msg).toBe('h2 keepalive fallback http/1.1 transport failed');
      expect(Number(dropErrs[0].ctx.preHeaderSilenceMs)).toBeGreaterThanOrEqual(50);
      expect(dropErrs[0].ctx.transportAttemptedCount).toBe(2);
      expect(dropErrs[0].ctx.transportCompletedCount).toBe(0);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('bounds SSE DONE tracker memory on 8 MiB single lines, handles compressed H2 backpressure, and schedules PING from send time without RTT drift', async () => {
    const tracker = createChatSseDoneTracker();
    tracker.push(Buffer.from('data: ', 'utf8'));
    const chunk64k = Buffer.alloc(64 * 1024, 0x61);
    for (let i = 0; i < 128; i += 1) {
      tracker.push(chunk64k);
    }
    tracker.push(Buffer.from('\n\ndata: [DONE]\n\n', 'utf8'));
    tracker.finish();
    expect(tracker.hasCompleteDoneEvent()).toBe(true);

    const gzSse = gzipSync(Buffer.from(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Z'.repeat(300 * 1024) } }] })}\n\ndata: [DONE]\n\n`,
      'utf8',
    ));
    const pingArrivalTimes: number[] = [];
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (session) => {
      session.on('error', () => {});
      session.on('ping', () => {
        pingArrivalTimes.push(Date.now());
      });
    });
    let sendCompressed = true;
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        if (sendCompressed) {
          stream.respond({ ':status': 200, 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
          stream.end(gzSse);
          return;
        }
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        stream.write('data: {"choices":[{"delta":{"content":"wait"}}]}\n\n');
        // real-wait: hold stream open long enough for multiple send-time scheduled PING frames.
        const timer = setTimeout(() => {
          if (!stream.destroyed) stream.end('data: [DONE]\n\n');
        }, 260);
        stream.once('close', () => clearTimeout(timer));
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const delayingProxy = createNetServer((clientSocket) => {
      const upstreamSocket = netConnect({ host: '127.0.0.1', port: upstreamPort });
      clientSocket.on('data', (chunk) => {
        if (!upstreamSocket.destroyed) upstreamSocket.write(chunk);
      });
      upstreamSocket.on('data', (chunk) => {
        if (!sendCompressed && chunk.length < 128) {
          // real-wait: inject 30ms RTT delay on small H2 control/PING ACK frames to verify no interval+RTT drift.
          setTimeout(() => {
            if (!clientSocket.destroyed) clientSocket.write(chunk);
          }, 30);
          return;
        }
        if (!clientSocket.destroyed) clientSocket.write(chunk);
      });
      clientSocket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.once('close', () => upstreamSocket.destroy());
      upstreamSocket.once('close', () => clientSocket.destroy());
    });
    const delayPort = await listenAnyLoopbackServer(delayingProxy);
    cleanups.push(() => new Promise<void>((resolve) => delayingProxy.close(() => resolve())));

    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${delayPort}`,
      transformRequest: [],
      routingTransform: () => ({ upstreamH2Keepalive: true }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        pingIntervalMs: 60,
        pingAckTimeoutMs: 250,
        rxWindowBytes: 64 * 1024,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    sendCompressed = true;
    const gzRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(gzRes.error).toBeUndefined();
    expect(gzRes.status).toBe(200);

    sendCompressed = false;
    pingArrivalTimes.length = 0;
    const cadenceRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(cadenceRes.error).toBeUndefined();
    expect(cadenceRes.status).toBe(200);
    expect(pingArrivalTimes.length).toBeGreaterThanOrEqual(3);
    const intervals = pingArrivalTimes.slice(1).map((ts, idx) => ts - pingArrivalTimes[idx]);
    const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    expect(avgInterval).toBeLessThan(82);
  });

  it('keeps 413 and 422 recovery locked to H2, notifies lifecycle on revalidation throw, and cleans up worker on in-flight dispose', async () => {
    let mode: '413' | '422' | 'hang_for_dispose' = '413';
    const seenProtocols: string[] = [];
    let attempt = 0;
    let streamArrived!: () => void;
    const streamArrivedPromise = new Promise<void>((r) => { streamArrived = r; });

    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert, allowHTTP1: true });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('request', (req, res) => {
      attempt += 1;
      seenProtocols.push(req.httpVersion);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (mode === '413' && bodyText.includes('TOO_LARGE_FLAG')) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'payload too large' } }));
          return;
        }
        if (mode === '422' && bodyText.includes('UNPROCESSABLE_FLAG')) {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'unprocessable_field' } }));
          return;
        }
        if (mode === 'hang_for_dispose') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"open"}}]}\n\n');
          streamArrived();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const rule422: RecoveryRule = {
      id: 'strip-422-field',
      statusCodes: [422],
      enabled: () => true,
      matches: (text) => text.includes('unprocessable_field'),
      strip: (body) => {
        const obj = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        if (!('flag' in obj)) return null;
        delete obj.flag;
        return Buffer.from(JSON.stringify(obj), 'utf8');
      },
    };

    let workerPid: number | undefined;
    const lifecycleFailures: string[] = [];
    const captured = createCaptureLogger();
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      recoveryRules: [rule422],
      logger: captured.logger,
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onFailure: (f) => { lifecycleFailures.push(f); },
        },
      }),
      oversizedRequestRecovery: () => async () => Buffer.from(JSON.stringify({ model: 'm', stream: true }), 'utf8'),
      h2Keepalive: {
        forkWorker: forkBundledWorker(undefined, (child) => { workerPid = child.pid; }),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    mode = '413';
    seenProtocols.length = 0;
    const r413 = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true, pad: 'TOO_LARGE_FLAG' }));
    expect(r413.error).toBeUndefined();
    expect(r413.status).toBe(200);
    expect(seenProtocols).toEqual(['2.0', '2.0']);
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport completed' && l.ctx.reqId === 1 && l.ctx.proxyRecoveryRetries === 1)).toBe(true);

    mode = '422';
    seenProtocols.length = 0;
    const r422 = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true, flag: 'UNPROCESSABLE_FLAG' }));
    expect(r422.error).toBeUndefined();
    expect(r422.status).toBe(200);
    expect(seenProtocols).toEqual(['2.0', '2.0']);
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport completed' && l.ctx.reqId === 2 && l.ctx.proxyRecoveryRetries === 1)).toBe(true);

    const attemptBeforeThrow = attempt;
    let throwInBeforeRetry = false;
    const revalThrowLogs = createCaptureLogger();
    const revalFailures: string[] = [];
    const revalProxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${upstreamPort}`,
      transformRequest: [],
      logger: revalThrowLogs.logger,
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onStart: () => { throwInBeforeRetry = true; },
          onFailure: (f) => { revalFailures.push(f); },
        },
      }),
      revalidateBeforeDispatch: () => {
        if (throwInBeforeRetry) throw new Error('revalidate_exploded');
        return null;
      },
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });
    try {
      const rThrow = await postStreamRequest(revalProxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(rThrow.status).toBe(503);
      expect(attempt).toBe(attemptBeforeThrow);
      expect(revalFailures).toContain('retry-error');
      expect(revalThrowLogs.logs.some((l) => l.msg === 'h2 keepalive dispatch revalidation failed' && l.ctx.reason === 'dispatch_revalidation_error')).toBe(true);
    } finally {
      await revalProxy.dispose();
    }

    mode = 'hang_for_dispose';
    const attemptBeforeDispose = attempt;
    const inflightPromise = postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    await streamArrivedPromise;
    await proxy.dispose();
    proxy = null;
    const inflightRes = await inflightPromise;
    expect(inflightRes.error).toBeDefined();
    expect(attempt).toBe(attemptBeforeDispose + 1);
    expect(workerPid).toBeTypeOf('number');
    expect(await waitForProcessExit(workerPid!)).toBe(true);
    expect(lifecycleFailures).toHaveLength(1);
    expect(['client-aborted', 'request-error', 'response-error', 'response-closed']).toContain(lifecycleFailures[0]);
    const req3TerminalLogs = captured.logs.filter(
      (l) => l.ctx.reqId === 3 && (
        l.msg === 'h2 keepalive upstream transport failed'
        || l.msg === 'h2 keepalive upstream transport cancelled'
      ),
    );
    expect(req3TerminalLogs).toHaveLength(1);
  });

  it('strips Content-Length on matched 2xx SSE so a truncated stream cannot poison the next keep-alive request on the same socket', async () => {
    const truncatedDelta = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
    expect(Buffer.byteLength(truncatedDelta)).toBe(53);
    const validSse = 'data: {"choices":[{"delta":{"content":"ok-next"}}]}\n\ndata: [DONE]\n\n';

    let h2RequestNum = 0;
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        h2RequestNum += 1;
        if (h2RequestNum === 1) {
          stream.respond({
            ':status': 200,
            'content-type': 'text/event-stream',
            'content-length': String(Buffer.byteLength(truncatedDelta)),
          });
          stream.write(truncatedDelta);
          // real-wait: delay END_STREAM after sending Content-Length bytes to reproduce premature keepAlive socket reuse.
          const timer = setTimeout(() => {
            if (!stream.destroyed) stream.end();
          }, 220);
          stream.once('close', () => clearTimeout(timer));
          return;
        }
        stream.respond({
          ':status': 200,
          'content-type': 'text/event-stream',
          'content-length': String(Buffer.byteLength(validSse)),
        });
        stream.end(validSse);
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    let h1RequestNum = 0;
    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        h1RequestNum += 1;
        if (h1RequestNum === 1) {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(truncatedDelta)}\r\nConnection: close\r\n\r\n${truncatedDelta}`,
          );
          // real-wait: hold connection open briefly before FIN after Content-Length bytes.
          const timer = setTimeout(() => {
            if (!socket.destroyed) socket.end();
          }, 180);
          socket.once('close', () => clearTimeout(timer));
          return;
        }
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(validSse)}\r\nConnection: close\r\n\r\n${validSse}`,
        );
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const [label, upstreamPort] of [['h2', h2Port], ['h1-fallback', h1Port]] as const) {
        const logs = createCaptureLogger();
        const p = await createAnthropicCompatProxy({
          upstream: `https://127.0.0.1:${upstreamPort}`,
          transformRequest: [],
          logger: logs.logger,
          routingTransform: () => ({ upstreamH2Keepalive: true }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            tlsCaPemForTest: certPair.cert,
            allowLoopbackTargetForTest: true,
          },
        });
        const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
        try {
          const r1 = await postStreamRequest(
            p.url,
            '/chat/completions',
            JSON.stringify({ model: 'm', stream: true }),
            {},
            { agent },
          );
          expect(r1.headers['content-length'], `${label} r1 must strip content-length`).toBeUndefined();
          expect(r1.error, `${label} r1 must fail as truncated instead of clean 200`).toBeDefined();

          const r2 = await postStreamRequest(
            p.url,
            '/chat/completions',
            JSON.stringify({ model: 'm', stream: true }),
            {},
            { agent },
          );
          expect(r2.error, `${label} r2 must not suffer delayed ECONNRESET`).toBeUndefined();
          expect(r2.status, label).toBe(200);
          expect(r2.headers['content-length'], `${label} r2 must strip content-length`).toBeUndefined();
          expect(r2.body.toString('utf8'), label).toContain('data: [DONE]');
        } finally {
          agent.destroy();
          await p.dispose();
        }
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('enforces single-pass backpressured gzip validation on low-compressibility SSE and fails fast on corrupt gzip for H2 and H1 fallback', async () => {
    const sseParts: string[] = [];
    for (let i = 0; i < 64; i += 1) {
      const incompressible = randomBytes(16 * 1024).toString('base64');
      sseParts.push(`data: {"choices":[{"delta":{"content":"${incompressible}"}}]}\n\n`);
    }
    sseParts.push('data: [DONE]\n\n');
    const lowCompGz = gzipSync(Buffer.from(sseParts.join(''), 'utf8'), { level: 1 });
    expect(lowCompGz.byteLength).toBeGreaterThan(500 * 1024);

    let mode: 'valid_gzip' | 'corrupt_gzip_open' = 'valid_gzip';
    let h2PingCount = 0;
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => {
      s.on('error', () => {});
      s.on('ping', () => { h2PingCount += 1; });
    });
    h2Origin.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
        if (mode === 'valid_gzip') {
          stream.end(lowCompGz);
          return;
        }
        stream.write(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0xff, 0xff, 0xff, 0xff]));
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        if (mode === 'valid_gzip') {
          socket.end(Buffer.concat([
            Buffer.from(
              'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\nConnection: close\r\n\r\n',
              'utf8',
            ),
            lowCompGz,
          ]));
          return;
        }
        socket.write(Buffer.concat([
          Buffer.from(
            'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\nConnection: close\r\n\r\n',
            'utf8',
          ),
          Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0xff, 0xff, 0xff, 0xff]),
        ]));
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const origGunzipWrite = Gunzip.prototype.write;
    let gunzipWriteCalls = 0;
    let writesWhileNeedDrain = 0;
    let peakWritableLength = 0;
    const resetGunzipStats = (): void => {
      gunzipWriteCalls = 0;
      writesWhileNeedDrain = 0;
      peakWritableLength = 0;
    };
    Gunzip.prototype.write = function patchedGunzipWrite(this: Gunzip, ...args: Parameters<Gunzip['write']>) {
      gunzipWriteCalls += 1;
      if (this.writableNeedDrain) writesWhileNeedDrain += 1;
      const ret = origGunzipWrite.apply(this, args);
      if (this.writableLength > peakWritableLength) peakWritableLength = this.writableLength;
      return ret;
    } as typeof Gunzip.prototype.write;

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      mode = 'valid_gzip';
      resetGunzipStats();
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h2Port}`,
        transformRequest: [],
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          rxWindowBytes: 64 * 1024,
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const h2BundledRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(h2BundledRes.error).toBeUndefined();
      expect(h2BundledRes.status).toBe(200);
      expect(gunzipWriteCalls).toBe(0);

      mode = 'corrupt_gzip_open';
      h2PingCount = 0;
      const corruptH2Logs = createCaptureLogger();
      await proxy.dispose();
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h2Port}`,
        transformRequest: [],
        logger: corruptH2Logs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          pingIntervalMs: 35,
          pingAckTimeoutMs: 250,
          streamInactivityTimeoutMs: 1200,
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const tBadH2 = Date.now();
      const badH2Res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(Date.now() - tBadH2).toBeLessThan(500);
      expect(Boolean(badH2Res.error) || badH2Res.status === 502).toBe(true);
      expect(h2PingCount).toBeLessThanOrEqual(2);
      expect(corruptH2Logs.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_invalid_response')).toBe(true);
      await proxy.dispose();
      proxy = null;

      mode = 'valid_gzip';
      resetGunzipStats();
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h2Port}`,
        transformRequest: [],
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          rxWindowBytes: 64 * 1024,
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
          forkWorker: () => {
            let workerHandler: ((m: unknown) => void) | null = null;
            let parentHandler: ((m: unknown) => void) | null = null;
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
      const h2InProcRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(h2InProcRes.error).toBeUndefined();
      expect(h2InProcRes.status).toBe(200);
      expect(gunzipWriteCalls).toBeGreaterThan(20);
      expect(writesWhileNeedDrain).toBe(0);
      expect(peakWritableLength).toBeLessThan(256 * 1024);
      await proxy.dispose();
      proxy = null;

      mode = 'valid_gzip';
      resetGunzipStats();
      const h1Logs = createCaptureLogger();
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: h1Logs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      const h1GzRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(h1GzRes.error).toBeUndefined();
      expect(h1GzRes.status).toBe(200);
      expect(gunzipWriteCalls).toBeGreaterThan(10);
      expect(writesWhileNeedDrain).toBe(0);
      expect(peakWritableLength).toBeLessThan(256 * 1024);

      mode = 'corrupt_gzip_open';
      const tBadH1 = Date.now();
      const badH1Res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(Date.now() - tBadH1).toBeLessThan(500);
      expect(Boolean(badH1Res.error) || badH1Res.status === 502).toBe(true);
      expect(h1Logs.logs.some((l) => l.msg === 'h2 keepalive fallback http/1.1 transport failed' && l.ctx.reason === 'h2_invalid_response')).toBe(true);
    } finally {
      Gunzip.prototype.write = origGunzipWrite;
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('redacts query on post-transform 413 and outbound proxy resolver errors when H2 keepalive is enabled while preserving off-mode logs', async () => {
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: [DONE]\n\n');
    });
    const originPort = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const expandTransform = (body: unknown) => {
      if (body && typeof body === 'object') {
        return { ...(body as Record<string, unknown>), expanded: 'X'.repeat(3000) };
      }
      return body;
    };

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const on413Logs = createCaptureLogger();
      const on413Proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${originPort}`,
        maxRequestBodyBytes: 1024,
        transformRequest: [expandTransform],
        logger: on413Logs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      try {
        const res = await postStreamRequest(
          on413Proxy.url,
          '/chat/completions?key=secret-413-query',
          JSON.stringify({ model: 'm', stream: true }),
        );
        expect(res.status).toBe(413);
        const serialized = JSON.stringify(on413Logs.logs);
        expect(serialized).not.toContain('secret-413-query');
      } finally {
        await on413Proxy.dispose();
      }

      const off413Logs = createCaptureLogger();
      const off413Proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${originPort}`,
        maxRequestBodyBytes: 1024,
        transformRequest: [expandTransform],
        logger: off413Logs.logger,
      });
      try {
        const res = await postStreamRequest(
          off413Proxy.url,
          '/chat/completions?key=visible-when-off',
          JSON.stringify({ model: 'm', stream: true }),
        );
        expect(res.status).toBe(413);
        expect(JSON.stringify(off413Logs.logs)).toContain('visible-when-off');
      } finally {
        await off413Proxy.dispose();
      }

      const fakeResolverErr = new Error('proxy http://fakeuser:fakepass-secret@198.51.100.10:8080 unreachable');
      const onResolverLogs = createCaptureLogger();
      const onResolverProxy = await createAnthropicCompatProxy({
        upstream: 'https://api.business.githubcopilot.com',
        transformRequest: [],
        logger: onResolverLogs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        resolveOutboundProxy: async () => { throw fakeResolverErr; },
        h2Keepalive: {
          connectTimeoutMs: 120,
          forkWorker: () => ({
            postMessage() {},
            kill() { return true; },
            on() {},
          }),
          tlsCaPemForTest: certPair.cert,
        },
      });
      try {
        const res = await postStreamRequest(
          onResolverProxy.url,
          '/chat/completions',
          JSON.stringify({ model: 'm', stream: true }),
        );
        expect(res.status).toBe(502);
        const serialized = JSON.stringify(onResolverLogs.logs);
        expect(serialized).not.toContain('fakepass-secret');
        expect(serialized).not.toContain('fakeuser');
        expect(onResolverLogs.logs.some((l) => l.msg.includes('outbound proxy resolver threw') && l.ctx.errorCode === 'outbound_proxy_resolver_error')).toBe(true);
      } finally {
        await onResolverProxy.dispose();
      }

      let offResolverCalled = false;
      const offResolverLogs = createCaptureLogger();
      const offResolverProxy = await createAnthropicCompatProxy({
        upstream: 'https://api.business.githubcopilot.com',
        transformRequest: [],
        logger: offResolverLogs.logger,
        resolveOutboundProxy: async () => {
          offResolverCalled = true;
          throw fakeResolverErr;
        },
        revalidateBeforeDispatch: () => (offResolverCalled
          ? {
              localHandler: async ({ res }) => {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end('{}');
              },
            }
          : null),
      });
      try {
        const res = await postStreamRequest(
          offResolverProxy.url,
          '/chat/completions',
          JSON.stringify({ model: 'm', stream: true }),
        );
        expect(res.status).toBe(503);
        expect(JSON.stringify(offResolverLogs.logs)).toContain('fakepass-secret');
      } finally {
        await offResolverProxy.dispose();
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('returns explicit 503 and single retry-error without hanging or resending when revalidateBeforeDispatch throws during 413 or 400 recovery', async () => {
    let originPosts = 0;
    let responseMode: '413' | '400_size' = '413';
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (req, res) => {
      originPosts += 1;
      req.resume();
      req.on('end', () => {
        if (responseMode === '413') {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'payload too large' } }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'request body too large (exceeds max request size)' } }));
      });
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    for (const mode of ['413', '400_size'] as const) {
      responseMode = mode;
      originPosts = 0;
      let throwOnRecoveryRevalidate = false;
      const failures: string[] = [];
      const completes: number[] = [];
      const logs = createCaptureLogger();

      const p = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${upstreamPort}`,
        transformRequest: [],
        logger: logs.logger,
        routingTransform: () => ({
          upstreamH2Keepalive: true,
          forwardLifecycle: {
            onComplete: (s) => { completes.push(s); },
            onFailure: (f) => { failures.push(f); },
          },
        }),
        oversizedRequestRecovery: mode === '413'
          ? () => async () => {
              throwOnRecoveryRevalidate = true;
              return Buffer.from(JSON.stringify({ model: 'm', stream: true, shrunk: true }), 'utf8');
            }
          : undefined,
        requestSizeRetry: mode === '400_size'
          ? async () => {
              throwOnRecoveryRevalidate = true;
              return Buffer.from(JSON.stringify({ model: 'm', stream: true, shrunk: true }), 'utf8');
            }
          : undefined,
        revalidateBeforeDispatch: () => {
          if (throwOnRecoveryRevalidate) throw new Error('recovery_revalidate_boom');
          return null;
        },
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });
      try {
        const t0 = Date.now();
        const res = await postStreamRequest(
          p.url,
          '/chat/completions',
          JSON.stringify({ model: 'm', stream: true, payload: 'large' }),
        );
        expect(Date.now() - t0, mode).toBeLessThan(1000);
        expect(res.error, mode).toBeUndefined();
        expect(res.status, mode).toBe(503);
        expect(res.body.toString('utf8'), mode).toContain('dispatch_revalidation_error');
        expect(originPosts, mode).toBe(1);
        expect(failures, mode).toEqual(['retry-error']);
        expect(completes, mode).toEqual([]);
      } finally {
        await p.dispose();
      }
    }
  });

  it('rejects H1 fallback 200 empty/comment-only/compressed-uncommitted SSE via failure callbacks and single terminal failure summary without calling onComplete or observerEnd', async () => {
    let bodyMode: 'empty' | 'comments_only' | 'comments_overflow' | 'gzip_empty' | 'gzip_non_sse' = 'empty';
    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        if (bodyMode === 'gzip_empty') {
          socket.end(
            'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Encoding: gzip\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
          );
          return;
        }
        if (bodyMode === 'gzip_non_sse') {
          const gzJson = gzipSync(Buffer.from('{"error":"not-sse"}', 'utf8'));
          socket.end(Buffer.concat([
            Buffer.from(
              `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: ${gzJson.byteLength}\r\nConnection: close\r\n\r\n`,
              'utf8',
            ),
            gzJson,
          ]));
          return;
        }
        const payload = bodyMode === 'empty'
          ? ''
          : bodyMode === 'comments_only'
            ? ': keepalive comment only\n\n'
            : ': '.padEnd(70 * 1024, 'c') + '\n\n';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
        );
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['empty', 'comments_only', 'comments_overflow', 'gzip_empty', 'gzip_non_sse'] as const) {
        bodyMode = mode;
        const logs = createCaptureLogger();
        const observerEnds: number[] = [];
        const observerErrors: string[] = [];
        const completes: number[] = [];
        const failures: Array<{ failure: string; status?: number }> = [];
        const p = await createAnthropicCompatProxy({
          upstream: `https://127.0.0.1:${h1Port}`,
          transformRequest: [],
          logger: logs.logger,
          responseObserver: () => ({
            onEnd: () => { observerEnds.push(1); },
            onError: (err) => { observerErrors.push(err.message); },
          }),
          routingTransform: () => ({
            upstreamH2Keepalive: true,
            forwardLifecycle: {
              onComplete: (s) => { completes.push(s); },
              onFailure: (failure, status) => { failures.push({ failure, status }); },
            },
          }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            tlsCaPemForTest: certPair.cert,
            allowLoopbackTargetForTest: true,
          },
        });
        try {
          const res = await postStreamRequest(p.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(res.status, mode).toBe(502);
          expect(observerEnds, mode).toEqual([]);
          expect(observerErrors, mode).toHaveLength(1);
          expect(completes, mode).toEqual([]);
          expect(failures, mode).toEqual([{ failure: 'response-error', status: 200 }]);
          const terminalLogs = logs.logs.filter(
            (l) => l.msg.startsWith('h2 keepalive fallback http/1.1 transport '),
          );
          expect(terminalLogs, mode).toHaveLength(1);
          expect(terminalLogs[0].msg, mode).toBe('h2 keepalive fallback http/1.1 transport failed');
          expect(terminalLogs[0].ctx.transportCompletedCount, mode).toBe(0);
        } finally {
          await p.dispose();
        }
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('distinguishes early client close after real [DONE] from mid-stream cancel, logs H1 fallback unmatched 400 terminals, and distinguishes unnegotiated ALPN from fallbackProtocol', async () => {
    let h2Mode: 'done_hold_open' | 'no_done_hold_open' = 'done_hold_open';
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        if (h2Mode === 'done_hold_open') {
          stream.write('data: {"choices":[{"delta":{"content":"final"}}]}\n\ndata: [DONE]\n\n');
        } else {
          stream.write('data: {"choices":[{"delta":{"content":"not-done-yet"}}]}\n\n');
        }
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const h2Logs = createCaptureLogger();
    const h2Completes: number[] = [];
    const h2Failures: string[] = [];
    proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${h2Port}`,
      transformRequest: [],
      logger: h2Logs.logger,
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onComplete: (s) => { h2Completes.push(s); },
          onFailure: (f) => { h2Failures.push(f); },
        },
      }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    h2Mode = 'done_hold_open';
    await new Promise<void>((resolve) => {
      const u = new URL('/chat/completions', proxy!.url);
      const body = Buffer.from(JSON.stringify({ model: 'm', stream: true }), 'utf8');
      const req = httpRequest({
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
      }, (res) => {
        let acc = '';
        res.on('data', (chunk: Buffer) => {
          acc += chunk.toString('utf8');
          if (acc.includes('data: [DONE]\n\n')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', () => resolve());
      req.end(body);
    });
    await new Promise<void>((resolve) => {
      // real-wait: allow proxy close handler and transport completion log to flush.
      setTimeout(resolve, 60);
    });
    expect(h2Completes).toEqual([200]);
    expect(h2Failures).toEqual([]);
    const earlyDoneLog = h2Logs.logs.find((l) => l.ctx.reqId === 1 && l.msg === 'h2 keepalive upstream transport completed');
    expect(earlyDoneLog).toBeDefined();
    expect(earlyDoneLog!.ctx.doneSeen).toBe(true);
    expect(earlyDoneLog!.ctx.earlyClientCloseAfterDone).toBe(true);
    expect(earlyDoneLog!.ctx.transportCompletedCount).toBe(1);
    expect(h2Logs.logs.some((l) => l.ctx.reqId === 1 && l.ctx.reason === 'client_cancelled')).toBe(false);

    h2Mode = 'no_done_hold_open';
    await postStreamRequest(
      proxy.url,
      '/chat/completions',
      JSON.stringify({ model: 'm', stream: true }),
      {},
      { cancelAfterFirstChunk: true },
    );
    await new Promise<void>((resolve) => {
      // real-wait: allow proxy cancel handler and transport cancellation log to flush.
      setTimeout(resolve, 60);
    });
    expect(h2Completes).toEqual([200]);
    expect(h2Failures).toEqual(['client-aborted']);
    const midCancelLog = h2Logs.logs.find((l) => l.ctx.reqId === 2 && l.msg === 'h2 keepalive upstream transport cancelled');
    expect(midCancelLog).toBeDefined();
    expect(midCancelLog!.ctx.reason).toBe('client_cancelled');
    expect(midCancelLog!.ctx.transportCompletedCount).toBe(1);
    await proxy.dispose();
    proxy = null;

    let noAlpnMode: 'unmatched_400' | 'ok_200' = 'unmatched_400';
    const noAlpnServer = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        if (noAlpnMode === 'unmatched_400') {
          const payload = JSON.stringify({ error: { message: 'unmatched_bad_request' } });
          socket.end(
            `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
          );
          return;
        }
        const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
        );
      });
    });
    const noAlpnPort = await listenAnyLoopbackServer(noAlpnServer);
    cleanups.push(() => new Promise<void>((resolve) => noAlpnServer.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const noAlpnLogs = createCaptureLogger();
      const unmatchedRule: RecoveryRule = {
        id: 'never-matches-rule',
        statusCodes: [400],
        enabled: () => true,
        matches: (text) => text.includes('some_other_error_code'),
        strip: () => null,
      };
      proxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${noAlpnPort}`,
        transformRequest: [],
        recoveryRules: [unmatchedRule],
        logger: noAlpnLogs.logger,
        routingTransform: () => ({ upstreamH2Keepalive: true }),
        h2Keepalive: {
          forkWorker: forkBundledWorker(),
          tlsCaPemForTest: certPair.cert,
          allowLoopbackTargetForTest: true,
        },
      });

      noAlpnMode = 'unmatched_400';
      const r400 = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(r400.status).toBe(400);
      const fallbackLog = noAlpnLogs.logs.find((l) => l.ctx.reqId === 1 && l.msg === 'h2 keepalive fallback to http/1.1');
      expect(fallbackLog).toBeDefined();
      expect(fallbackLog!.ctx.alpn).toBe('none');
      expect(fallbackLog!.ctx.fallbackProtocol).toBe('http/1.1');
      const terminal400 = noAlpnLogs.logs.find((l) => l.ctx.reqId === 1 && l.msg === 'h2 keepalive fallback http/1.1 transport completed');
      expect(terminal400).toBeDefined();
      expect(terminal400!.ctx.status).toBe(400);
      expect(terminal400!.ctx.alpn).toBe('none');
      expect(terminal400!.ctx.fallbackProtocol).toBe('http/1.1');
      expect(terminal400!.ctx.transportAttemptedCount).toBe(1);
      expect(terminal400!.ctx.transportCompletedCount).toBe(0);

      noAlpnMode = 'ok_200';
      const r200 = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(r200.status).toBe(200);
      const terminal200 = noAlpnLogs.logs.find((l) => l.ctx.reqId === 2 && l.msg === 'h2 keepalive fallback http/1.1 transport completed');
      expect(terminal200).toBeDefined();
      expect(terminal200!.ctx.alpn).toBe('none');
      expect(terminal200!.ctx.fallbackProtocol).toBe('http/1.1');
      expect(terminal200!.ctx.transportCompletedCount).toBe(1);
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('strips query on ingress 413 for Pi chat candidates and redacts responseObserver errors and content-type parameters on matched streams while preserving OFF and non-target logs', async () => {
    const bigPayload = Buffer.from(JSON.stringify({ model: 'm', stream: true, pad: 'A'.repeat(5 * 1024) }), 'utf8');
    const sendChunkedPost = (
      baseUrl: string,
      reqPath: string,
      payload: Buffer,
      extraHeaders: Record<string, string> = {},
    ): Promise<number> => new Promise((resolve) => {
      const u = new URL(reqPath, baseUrl);
      const req = httpRequest({
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
          ...extraHeaders,
        },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', () => resolve(0));
      req.write(payload.subarray(0, 2048));
      req.end(payload.subarray(2048));
    });

    const onIngressLogs = createCaptureLogger();
    const onIngressProxy = await createAnthropicCompatProxy({
      upstream: 'https://gateway.example.com',
      maxRequestBodyBytes: 1024,
      transformRequest: [],
      logger: onIngressLogs.logger,
      h2Keepalive: {
        forkWorker: () => ({ postMessage() {}, kill() { return true; }, on() {} }),
      },
    });
    try {
      const declaredRes = await postStreamRequest(
        onIngressProxy.url,
        '/chat/completions?key=ingress-declared-secret',
        bigPayload,
        { 'x-cindy-pi-session-id': 'pi-ing-s1' },
      );
      expect(declaredRes.status).toBe(413);
      const chunkedStatus = await sendChunkedPost(
        onIngressProxy.url,
        '/chat/completions?key=ingress-chunked-secret',
        bigPayload,
        { 'x-cindy-pi-session-id': 'pi-ing-s2' },
      );
      expect(chunkedStatus).toBe(413);
      const nonTargetRes = await postStreamRequest(
        onIngressProxy.url,
        '/v1/messages?key=non-target-ingress-visible',
        bigPayload,
      );
      expect(nonTargetRes.status).toBe(413);
      const serialized = JSON.stringify(onIngressLogs.logs);
      expect(serialized).not.toContain('ingress-declared-secret');
      expect(serialized).not.toContain('ingress-chunked-secret');
      expect(serialized).toContain('non-target-ingress-visible');
    } finally {
      await onIngressProxy.dispose();
    }

    const offIngressLogs = createCaptureLogger();
    const offIngressProxy = await createAnthropicCompatProxy({
      upstream: 'https://gateway.example.com',
      maxRequestBodyBytes: 1024,
      transformRequest: [],
      logger: offIngressLogs.logger,
    });
    try {
      const declaredRes = await postStreamRequest(
        offIngressProxy.url,
        '/chat/completions?key=off-declared-visible',
        bigPayload,
        { 'x-cindy-pi-session-id': 'pi-ing-off' },
      );
      expect(declaredRes.status).toBe(413);
      const chunkedStatus = await sendChunkedPost(
        offIngressProxy.url,
        '/chat/completions?key=off-chunked-visible',
        bigPayload,
        { 'x-cindy-pi-session-id': 'pi-ing-off-2' },
      );
      expect(chunkedStatus).toBe(413);
      const serialized = JSON.stringify(offIngressLogs.logs);
      expect(serialized).toContain('off-declared-visible');
      expect(serialized).toContain('off-chunked-visible');
    } finally {
      await offIngressProxy.dispose();
    }

    let respMode: 'sse_200' | 'buffered_400' | 'status_401' = 'sse_200';
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (req, res) => {
      req.resume();
      req.on('end', () => {
        if (respMode === 'sse_200') {
          res.writeHead(200, { 'content-type': 'text/event-stream; secret=sse-ct-secret' });
          res.end('data: {"choices":[{"delta":{"content":"OBSERVER_SSE_ECHO_SECRET"}}]}\n\ndata: [DONE]\n\n');
          return;
        }
        if (respMode === 'buffered_400') {
          res.writeHead(400, { 'content-type': 'application/json; secret=buf400-ct-secret' });
          res.end(JSON.stringify({ error: { message: 'OBSERVER_400_ECHO_SECRET' } }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json; secret=status401-ct-secret' });
        res.end(JSON.stringify({ error: { message: 'UNAUTHORIZED_BODY_SECRET' } }));
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        if (respMode === 'sse_200') {
          const body = 'data: {"choices":[{"delta":{"content":"OBSERVER_SSE_ECHO_SECRET"}}]}\n\ndata: [DONE]\n\n';
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; secret=sse-ct-secret\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }
        if (respMode === 'buffered_400') {
          const body = JSON.stringify({ error: { message: 'OBSERVER_400_ECHO_SECRET' } });
          socket.end(
            `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json; secret=buf400-ct-secret\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }
        const body = JSON.stringify({ error: { message: 'UNAUTHORIZED_BODY_SECRET' } });
        socket.end(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json; secret=status401-ct-secret\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const unmatchedRule: RecoveryRule = {
      id: 'unmatched-400-observer-test',
      statusCodes: [400],
      enabled: () => true,
      matches: () => false,
      strip: () => null,
    };
    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const [label, port] of [['h2', h2Port], ['h1-fallback', h1Port]] as const) {
        const logs = createCaptureLogger(true);
        const p = await createAnthropicCompatProxy({
          upstream: `https://127.0.0.1:${port}`,
          transformRequest: [],
          recoveryRules: [unmatchedRule],
          logger: logs.logger,
          responseObserver: () => ({
            onData: (chunk) => {
              throw new Error(`OBSERVER_ECHO:${chunk.toString('utf8')}`);
            },
          }),
          routingTransform: () => ({ upstreamH2Keepalive: true }),
          h2Keepalive: {
            forkWorker: forkBundledWorker(),
            tlsCaPemForTest: certPair.cert,
            allowLoopbackTargetForTest: true,
          },
        });
        try {
          respMode = 'sse_200';
          const r200 = await postStreamRequest(p.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(r200.status, `${label} 200`).toBe(200);
          respMode = 'buffered_400';
          const r400 = await postStreamRequest(p.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(r400.status, `${label} 400`).toBe(400);
          respMode = 'status_401';
          const r401 = await postStreamRequest(p.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(r401.status, `${label} 401`).toBe(401);

          const serialized = JSON.stringify(logs.logs);
          expect(serialized, label).not.toContain('OBSERVER_SSE_ECHO_SECRET');
          expect(serialized, label).not.toContain('OBSERVER_400_ECHO_SECRET');
          expect(serialized, label).not.toContain('UNAUTHORIZED_BODY_SECRET');
          expect(serialized, label).not.toContain('sse-ct-secret');
          expect(serialized, label).not.toContain('buf400-ct-secret');
          expect(serialized, label).not.toContain('status401-ct-secret');
          expect(logs.logs.some((l) => l.msg === 'responseObserver threw on data' && l.ctx.err === 'response_observer_error'), label).toBe(true);
          expect(logs.logs.some((l) => l.msg === 'responseObserver threw on buffered recovery response' && l.ctx.err === 'response_observer_error'), label).toBe(true);
          const warn401 = logs.logs.find((l) => l.msg === '◀ upstream response (non-2xx)' && l.ctx.status === 401);
          expect(warn401?.ctx.contentType, label).toBe('application/json');
        } finally {
          await p.dispose();
        }
      }

      const offLogs = createCaptureLogger(true);
      const offProxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [],
        logger: offLogs.logger,
        responseObserver: () => ({
          onData: (chunk) => {
            throw new Error(`OFF_OBSERVER_ECHO:${chunk.toString('utf8')}`);
          },
        }),
      });
      try {
        respMode = 'status_401';
        const r401 = await postStreamRequest(offProxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
        expect(r401.status).toBe(401);
        const serialized = JSON.stringify(offLogs.logs);
        expect(serialized).toContain('OFF_OBSERVER_ECHO');
        expect(serialized).toContain('status401-ct-secret');
      } finally {
        await offProxy.dispose();
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('preserves baseline 400 requestSizeRetry passthrough when h2Keepalive is off or request is non-target', async () => {
    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        const body = JSON.stringify({ error: { message: 'request body too large (exceeds max request size)' } });
        socket.end(
          `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    const originPort = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['off', 'on_non_target_path', 'on_non_target_nonstream'] as const) {
        let throwOnRecovery = false;
        const observerEnds: number[] = [];
        const completes: number[] = [];
        const failures: string[] = [];
        const logs = createCaptureLogger();
        const p = await createAnthropicCompatProxy({
          upstream: `https://127.0.0.1:${originPort}`,
          transformRequest: [],
          logger: logs.logger,
          responseObserver: () => ({
            onEnd: () => { observerEnds.push(1); },
          }),
          routingTransform: () => ({
            ...(mode === 'off' ? {} : { upstreamH2Keepalive: true }),
            forwardLifecycle: {
              onComplete: (s) => { completes.push(s); },
              onFailure: (f) => { failures.push(f); },
            },
          }),
          requestSizeRetry: async () => {
            throwOnRecovery = true;
            return Buffer.from(JSON.stringify({ model: 'm', stream: mode !== 'on_non_target_nonstream', shrunk: true }), 'utf8');
          },
          revalidateBeforeDispatch: () => {
            if (throwOnRecovery) throw new Error('recovery_reval_throw');
            return null;
          },
          ...(mode === 'off'
            ? {}
            : {
                h2Keepalive: {
                  forkWorker: () => { throw new Error('non-target must not fork worker'); },
                  tlsCaPemForTest: certPair.cert,
                  allowLoopbackTargetForTest: true,
                },
              }),
        });
        try {
          const reqPath = mode === 'on_non_target_path' ? '/v1/messages' : '/chat/completions';
          const res = await postStreamRequest(
            p.url,
            reqPath,
            JSON.stringify({ model: 'm', stream: mode !== 'on_non_target_nonstream', payload: 'large' }),
          );
          expect(res.status, mode).toBe(400);
          expect(observerEnds, mode).toEqual([1]);
          expect(completes, mode).toEqual([400]);
          expect(failures, mode).toEqual([]);
          expect(logs.logs.some((l) => l.msg === 'retry dispatch gate failed'), mode).toBe(false);
        } finally {
          await p.dispose();
        }
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });

  it('coordinates H2 terminal logs and counters on invalid 200 application/json with [DONE] and on proxy-stopped open 413 without client_cancelled', async () => {
    let originMode: 'json_with_done' | 'open_413' = 'json_with_done';
    let originPosts = 0;
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        originPosts += 1;
        if (originMode === 'json_with_done') {
          const delta53 = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
          stream.respond({ ':status': 200, 'content-type': 'application/json' });
          stream.write(delta53);
          stream.end('data: [DONE]\n\n');
          return;
        }
        stream.respond({ ':status': 413, 'content-type': 'application/json' });
        stream.write('{"error":{"message":"payload too large"}}');
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const jsonLogs = createCaptureLogger();
    const jsonObserverEnds: number[] = [];
    const jsonObserverErrors: string[] = [];
    const jsonCompletes: number[] = [];
    const jsonFailures: Array<{ failure: string; status?: number }> = [];
    const jsonProxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${h2Port}`,
      transformRequest: [],
      logger: jsonLogs.logger,
      responseObserver: () => ({
        onEnd: () => { jsonObserverEnds.push(1); },
        onError: (err) => { jsonObserverErrors.push(err.message); },
      }),
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onComplete: (s) => { jsonCompletes.push(s); },
          onFailure: (failure, status) => { jsonFailures.push({ failure, status }); },
        },
      }),
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });
    try {
      originMode = 'json_with_done';
      const res = await postStreamRequest(jsonProxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(res.status).toBe(502);
      expect(res.body.toString('utf8')).toContain('non_sse_stream_response');
      expect(jsonObserverEnds).toEqual([]);
      expect(jsonObserverErrors).toHaveLength(1);
      expect(jsonCompletes).toEqual([]);
      expect(jsonFailures).toEqual([{ failure: 'response-error', status: 200 }]);
      expect(jsonLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport completed')).toBe(false);
      const failedLogs = jsonLogs.logs.filter((l) => l.msg === 'h2 keepalive upstream transport failed');
      expect(failedLogs).toHaveLength(1);
      expect(failedLogs[0].ctx.reason).toBe('non_sse_stream_response');
      expect(failedLogs[0].ctx.transportCompletedCount).toBe(0);
    } finally {
      await jsonProxy.dispose();
    }

    originMode = 'open_413';
    originPosts = 0;
    let throwOnRecoveryRevalidate = false;
    const open413Logs = createCaptureLogger();
    const open413Failures: string[] = [];
    const open413Proxy = await createAnthropicCompatProxy({
      upstream: `https://127.0.0.1:${h2Port}`,
      transformRequest: [],
      logger: open413Logs.logger,
      routingTransform: () => ({
        upstreamH2Keepalive: true,
        forwardLifecycle: {
          onFailure: (f) => { open413Failures.push(f); },
        },
      }),
      oversizedRequestRecovery: () => async () => {
        throwOnRecoveryRevalidate = true;
        return Buffer.from(JSON.stringify({ model: 'm', stream: true, shrunk: true }), 'utf8');
      },
      revalidateBeforeDispatch: () => {
        if (throwOnRecoveryRevalidate) throw new Error('open413_reval_boom');
        return null;
      },
      h2Keepalive: {
        forkWorker: forkBundledWorker(),
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });
    try {
      const res = await postStreamRequest(
        open413Proxy.url,
        '/chat/completions',
        JSON.stringify({ model: 'm', stream: true, pad: 'B'.repeat(200) }),
      );
      expect(res.status).toBe(503);
      expect(res.body.toString('utf8')).toContain('dispatch_revalidation_error');
      expect(originPosts).toBe(1);
      expect(open413Failures).toEqual(['retry-error']);
      expect(open413Logs.logs.some((l) => l.msg === 'h2 keepalive upstream transport cancelled' || l.ctx.reason === 'client_cancelled')).toBe(false);
      const terminalLogs = open413Logs.logs.filter((l) => l.ctx.reqId === 1 && l.msg.startsWith('h2 keepalive upstream transport '));
      expect(terminalLogs).toHaveLength(1);
      expect(terminalLogs[0].msg).toBe('h2 keepalive upstream transport completed');
      expect(terminalLogs[0].ctx.status).toBe(413);
      expect(terminalLogs[0].ctx.proxyStoppedErrorBody).toBe(true);
      expect(terminalLogs[0].ctx.transportCompletedCount).toBe(0);
    } finally {
      await open413Proxy.dispose();
    }
  });

  it('redacts recovery runTransforms errors on 400/413 and transform.onRequestSettled errors on matched H2 and H1 fallback while preserving OFF logs', async () => {
    let originStatus: 400 | 413 = 400;
    let attemptNum = 0;
    const h2Origin = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Origin.on('session', (s) => { s.on('error', () => {}); });
    h2Origin.on('request', (req, res) => {
      req.resume();
      req.on('end', () => {
        attemptNum += 1;
        if (attemptNum === 1) {
          res.writeHead(originStatus, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: {
              message: originStatus === 413
                ? 'payload too large'
                : 'request body too large (exceeds max request size)',
            },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    const h2Port = await listenAnyLoopbackServer(h2Origin);
    cleanups.push(() => new Promise<void>((resolve) => h2Origin.close(() => resolve())));

    const h1Origin = tls.createServer({
      key: certPair.key,
      cert: certPair.cert,
      ALPNProtocols: ['http/1.1'],
    }, (socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, sep));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        if (Buffer.byteLength(buf.slice(sep + 4)) < expected) return;
        attemptNum += 1;
        if (attemptNum === 1) {
          const body = JSON.stringify({
            error: {
              message: originStatus === 413
                ? 'payload too large'
                : 'request body too large (exceeds max request size)',
            },
          });
          socket.end(
            `HTTP/1.1 ${originStatus} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          return;
        }
        const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
        );
      });
    });
    const h1Port = await listenAnyLoopbackServer(h1Origin);
    cleanups.push(() => new Promise<void>((resolve) => h1Origin.close(() => resolve())));

    const makeTransform = (label: string) => {
      const fn = Object.assign(
        (body: unknown, ctx: { url: string }) => {
          if (body && typeof body === 'object' && (body as Record<string, unknown>).recoveredMarker) {
            throw new Error(`RECOVER_TRANSFORM_BOOM:${ctx.url}:${String((body as Record<string, unknown>).recoveredMarker)}`);
          }
          return body;
        },
        {
          onRequestSettled: () => {
            throw new Error(`SETTLEMENT_SECRET_${label}`);
          },
        },
      );
      return fn;
    };

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const [transport, port] of [['h2', h2Port], ['h1-fallback', h1Port]] as const) {
        for (const status of [400, 413] as const) {
          originStatus = status;
          attemptNum = 0;
          const label = `${transport}_${status}`;
          const logs = createCaptureLogger();
          const p = await createAnthropicCompatProxy({
            upstream: `https://127.0.0.1:${port}`,
            transformRequest: [makeTransform(label)],
            logger: logs.logger,
            requestSizeController: {
              format: () => 'chat',
              control: async (_body, _format, policy) => {
                if (!policy.reason?.startsWith('retry:')) return null;
                const shrunk = {
                  model: 'm',
                  stream: true,
                  recoveredMarker: `RECOVERED_BODY_SECRET_${label}`,
                };
                return {
                  body: Buffer.from(JSON.stringify(shrunk), 'utf8'),
                  parsedBody: shrunk,
                  changed: true,
                  originalBytes: 300,
                  bytes: 80,
                  imageCount: 1,
                  removedImages: 1,
                  reason: policy.reason,
                };
              },
            },
            routingTransform: () => ({ upstreamH2Keepalive: true }),
            h2Keepalive: {
              forkWorker: forkBundledWorker(),
              tlsCaPemForTest: certPair.cert,
              allowLoopbackTargetForTest: true,
            },
          });
          try {
            const res = await postStreamRequest(
              p.url,
              `/chat/completions?key=recover-query-secret-${label}`,
              JSON.stringify({ model: 'm', stream: true, pad: 'P'.repeat(250) }),
            );
            expect(res.status, label).toBe(200);
            expect(attemptNum, label).toBe(2);
            const serialized = JSON.stringify(logs.logs);
            expect(serialized, label).not.toContain(`recover-query-secret-${label}`);
            expect(serialized, label).not.toContain(`RECOVERED_BODY_SECRET_${label}`);
            expect(serialized, label).not.toContain(`SETTLEMENT_SECRET_${label}`);
            expect(logs.logs.some((l) => l.msg === 'transform threw, skipping it' && l.ctx.err === 'transform_failed'), label).toBe(true);
            expect(logs.logs.some((l) => l.msg === 'request transform settlement hook threw' && l.ctx.err === 'request_transform_settlement_error'), label).toBe(true);
          } finally {
            await p.dispose();
          }
        }
      }

      originStatus = 400;
      attemptNum = 0;
      const offLogs = createCaptureLogger();
      const offProxy = await createAnthropicCompatProxy({
        upstream: `https://127.0.0.1:${h1Port}`,
        transformRequest: [makeTransform('off')],
        logger: offLogs.logger,
        requestSizeController: {
          format: () => 'chat',
          control: async (_body, _format, policy) => {
            if (!policy.reason?.startsWith('retry:')) return null;
            const shrunk = {
              model: 'm',
              stream: true,
              recoveredMarker: 'OFF_RECOVERED_VISIBLE',
            };
            return {
              body: Buffer.from(JSON.stringify(shrunk), 'utf8'),
              parsedBody: shrunk,
              changed: true,
              originalBytes: 300,
              bytes: 80,
              imageCount: 1,
              removedImages: 1,
              reason: policy.reason,
            };
          },
        },
      });
      try {
        const res = await postStreamRequest(
          offProxy.url,
          '/chat/completions?key=off-recover-query-visible',
          JSON.stringify({ model: 'm', stream: true, pad: 'P'.repeat(250) }),
        );
        expect(res.status).toBe(200);
        const serialized = JSON.stringify(offLogs.logs);
        expect(serialized).toContain('off-recover-query-visible');
        expect(serialized).toContain('OFF_RECOVERED_VISIBLE');
        expect(serialized).toContain('SETTLEMENT_SECRET_off');
      } finally {
        await offProxy.dispose();
      }
    } finally {
      if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    }
  });
});
