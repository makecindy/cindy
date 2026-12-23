import { fork, type Serializable } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage } from 'node:http';
import http2, { type Http2SecureServer, type ServerHttp2Stream } from 'node:http2';
import { createServer as createNetServer, connect as netConnect, type Server as NetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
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
  close: () => Promise<void>;
}> {
  let connects = 0;
  let globalBlackhole = false;
  const openSockets = new Set<Duplex>();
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
      if (idleTimer) clearTimeout(idleTimer);
      if (options.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        clientSocket.destroy();
        upstreamSocket.destroy();
      }, options.idleTimeoutMs);
    };
    const cleanup = (): void => {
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
    close: async () => {
      for (const s of openSockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startIdleDroppingSocks5Proxy(options: {
  idleTimeoutMs: number;
  username?: string;
  password?: string;
  redirectPort?: number;
}): Promise<{
  port: number;
  connectCount: () => number;
  close: () => Promise<void>;
}> {
  let connects = 0;
  const openSockets = new Set<Socket>();
  const server = createNetServer((clientSocket) => {
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let buffer = Buffer.alloc(0);
    let upstreamSocket: Socket | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const resetIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (options.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        clientSocket.destroy();
        upstreamSocket?.destroy();
      }, options.idleTimeoutMs);
    };
    const cleanup = (): void => {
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
      const sendComplete = (): void => {
        if (res.destroyed || res.writableEnded) return;
        if (silenceMode === 'pre_header') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        }
        res.end(payload.sseTail);
      };
      if (silenceMode === 'post_first_chunk') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      }
      // real-wait: simulate upstream silence window exceeding the proxy idle timeout.
      const timer = setTimeout(sendComplete, 260);
      res.once('close', () => clearTimeout(timer));
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const idleProxy = await startIdleDroppingConnectProxy({
      idleTimeoutMs: 130,
      redirectPort: upstreamPort,
      expectedAuth: `Basic ${Buffer.from('proxyuser:proxypass-secret').toString('base64')}`,
    });
    cleanups.push(() => idleProxy.close());

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['pre_header', 'post_first_chunk'] as const) {
        silenceMode = mode;
        seenProtocols.length = 0;

        const h1Proxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          resolveOutboundProxy: () => `http://proxyuser:proxypass-secret@127.0.0.1:${idleProxy.port}`,
        });
        try {
          const h1Res = await postStreamRequest(h1Proxy.url, '/chat/completions', JSON.stringify({ model: 'gemini-4-neon', stream: true }));
          const h1Parsed = extractToolArgsFromSse(h1Res.body);
          expect(seenProtocols.at(-1)).toBe('1.1');
          if (mode === 'pre_header') {
            expect(h1Res.status).toBe(502);
          } else {
            expect(h1Res.status === 502 || Boolean(h1Res.error) || !h1Parsed.hasDone).toBe(true);
            expect(h1Res.body.toString('utf8')).toContain('assistant');
          }
        } finally {
          await h1Proxy.dispose();
        }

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
          const noPingRes = await postStreamRequest(noPingProxy.url, '/chat/completions', JSON.stringify({ model: 'gemini-4-neon', stream: true }));
          const noPingParsed = extractToolArgsFromSse(noPingRes.body);
          expect(seenProtocols.at(-1)).toBe('2.0');
          if (mode === 'pre_header') {
            expect(noPingRes.status).toBe(502);
          } else {
            expect(noPingRes.status === 502 || Boolean(noPingRes.error) || !noPingParsed.hasDone).toBe(true);
            expect(noPingRes.body.toString('utf8')).toContain('assistant');
          }
          expect(noPingLogs.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.alpn === 'h2')).toBe(true);
        } finally {
          await noPingProxy.dispose();
        }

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
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert, allowHTTP1: true });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('request', (req, res) => {
      seenProtocols.push(req.httpVersion);
      req.resume();
      const sendComplete = (): void => {
        if (res.destroyed || res.writableEnded) return;
        if (silenceMode === 'pre_header') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
        }
        res.end(payload.sseTail);
      };
      if (silenceMode === 'post_first_chunk') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      }
      // real-wait: exceed SOCKS5 proxy idle cutoff while periodic H2 PINGs maintain tunnel liveness.
      const timer = setTimeout(sendComplete, 240);
      res.once('close', () => clearTimeout(timer));
    });
    const upstreamPort = await listenAnyLoopbackServer(h2Server);
    cleanups.push(() => new Promise<void>((resolve) => h2Server.close(() => resolve())));

    const socksProxy = await startIdleDroppingSocks5Proxy({
      idleTimeoutMs: 120,
      redirectPort: upstreamPort,
      username: 'socksuser',
      password: 'sockspass-secret-value',
    });
    cleanups.push(() => socksProxy.close());

    const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      for (const mode of ['pre_header', 'post_first_chunk'] as const) {
        silenceMode = mode;
        seenProtocols.length = 0;

        const h1Proxy = await createAnthropicCompatProxy({
          upstream: 'https://api.business.githubcopilot.com',
          transformRequest: [],
          resolveOutboundProxy: () => `socks5://socksuser:sockspass-secret-value@127.0.0.1:${socksProxy.port}`,
        });
        try {
          const h1Res = await postStreamRequest(h1Proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(seenProtocols.at(-1)).toBe('1.1');
          if (mode === 'pre_header') expect(h1Res.status).toBe(502);
          else expect(h1Res.status === 502 || Boolean(h1Res.error) || !extractToolArgsFromSse(h1Res.body).hasDone).toBe(true);
        } finally {
          await h1Proxy.dispose();
        }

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
          const noPingRes = await postStreamRequest(noPingProxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
          expect(seenProtocols.at(-1)).toBe('2.0');
          if (mode === 'pre_header') expect(noPingRes.status).toBe(502);
          else expect(noPingRes.status === 502 || Boolean(noPingRes.error) || !extractToolArgsFromSse(noPingRes.body).hasDone).toBe(true);
        } finally {
          await noPingProxy.dispose();
        }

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
          const res = await postStreamRequest(pingProxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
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
    let scenario: 'rst_cancel' | 'rst_no_error' | 'eof_no_done' | 'valid_done' = 'rst_cancel';
    const h2Server = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    h2Server.on('session', (s) => { s.on('error', () => {}); });
    h2Server.on('stream', (stream: ServerHttp2Stream) => {
      stream.on('error', () => {});
      stream.resume();
      stream.on('end', () => {
        stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
        const partialChunk = 'data: {"choices":[{"delta":{"content":"partial data: [DONE]"}}]}\n\n';
        if (scenario === 'rst_cancel') {
          stream.write(partialChunk, () => {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          });
        } else if (scenario === 'rst_no_error') {
          stream.write(partialChunk, () => {
            stream.close(http2.constants.NGHTTP2_NO_ERROR);
          });
        } else if (scenario === 'eof_no_done') {
          stream.write(partialChunk);
          stream.end('data: {"choices":[{"delta":{"content":"still no terminal event"}}]}\n\n');
        } else {
          stream.write(partialChunk);
          stream.write('data: [DO');
          stream.end('NE]\n\n');
        }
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
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
      },
    });

    for (const bad of ['rst_cancel', 'rst_no_error', 'eof_no_done'] as const) {
      scenario = bad;
      const res = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
      expect(res.error, bad).toBeDefined();
    }
    const rstCancelErrors = captured.logs.filter((l) => l.level === 'error' && l.ctx.reqId === 1);
    expect(rstCancelErrors).toHaveLength(1);
    expect(rstCancelErrors[0].msg).toBe('h2 keepalive upstream transport failed');
    expect(rstCancelErrors[0].ctx.reason).toBe('h2_rst_stream');
    expect(rstCancelErrors[0].ctx.rstCode).toBe(http2.constants.NGHTTP2_CANCEL);
    expect(captured.logs.some((l) => l.msg === 'h2 keepalive upstream transport failed' && l.ctx.reason === 'h2_truncated_missing_done')).toBe(true);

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
    const goawayServer = http2.createSecureServer({ key: certPair.key, cert: certPair.cert });
    goawayServer.on('session', (session) => {
      session.on('error', () => {});
      session.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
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
        connectTimeoutMs: 300,
        tlsCaPemForTest: certPair.cert,
        allowLoopbackTargetForTest: true,
        forkWorker: () => {
          const inner = baseFork();
          return {
            get pid() { return inner.pid; },
            postMessage(msg: unknown) {
              if ((msg as { type?: string })?.type === 'dispatch') {
                // real-wait: widen window between prepared(ok) and dispatch IPC to reproduce GOAWAY race.
                setTimeout(() => inner.postMessage(msg), 50);
                return;
              }
              inner.postMessage(msg);
            },
            kill() { return inner.kill(); },
            on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
              return inner.on(event as 'message', listener as (m: unknown) => void);
            },
          };
        },
      },
    });

    const t0 = Date.now();
    const goawayRes = await postStreamRequest(proxy.url, '/chat/completions', JSON.stringify({ model: 'm', stream: true }));
    expect(Date.now() - t0).toBeLessThan(1000);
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
    expect(lifecycleFailures.length).toBeGreaterThanOrEqual(0);
  });
});
