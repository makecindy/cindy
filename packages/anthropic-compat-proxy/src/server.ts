import { installResponseGuard } from './response-guard.js';
import { collectRecoverableBody, reserveAttachmentTransferDisk } from './oversized-attachments.js';
import { countInlineRequestImages, mergeRequestSizeBudgets, requestSizeBudgetAfterRejection, requestSizeModelFamily, summarizeInlineRequestImages, withParsedBodyHint, type ImageRouteInfo, type InlineImageSourceStats, type RequestSizeBudget, type WireFormat } from './request-size-control.js';
import { classifyRequestSizeError, type RequestSizeError } from './request-size-errors.js';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket, TcpSocketConnectOpts } from 'node:net';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { URL } from 'node:url';
import {
  brotliDecompressSync,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from 'node:zlib';

import { DEFAULT_THREAD_ID_HEADERS, selectedHeaderValue, STABLE_THREAD_ID_HEADERS } from './headers.js';
import {
  formatAuthority,
  formatHostHeader,
  isLoopbackHostname,
  OutboundProxyAgentPool,
  outboundProxyAgentKey,
  parseOutboundProxyUrl,
  redactProxyUrlForLog,
  TunnelingHttpsAgent,
  type OutboundProxyAgent,
  type OutboundProxyTarget,
} from './outbound-proxy.js';
import {
  H2KeepaliveClient,
  H2KeepaliveTransportError,
  type H2IncomingResponseLike,
  type H2PreparedHandle,
} from './h2-keepalive-client.js';
import {
  createChatSseDoneTracker,
  isStrictCopilotBusinessChatCompletionsPath,
  isStrictCopilotBusinessTarget,
  type ChatSseDoneTracker,
  type H2KeepaliveErrorCode,
  type H2KeepaliveErrorStage,
} from './h2-keepalive-protocol.js';
import {
  decodeZstdJsonRequest, encodedRequestLimit, isZstdEncoded, REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES, tryAcquireDecodingSlot,
} from './request-body-decoding.js';
import { Socks5HttpAgent, Socks5HttpsAgent } from './socks5.js';
import { describeUpstreamRequestFailure } from './upstream-failure.js';
import { stripNonAnthropicFields, stripToolUseProviderSpecificFields } from './transform.js';
import {
  collectToolUseIdsForResponseRewrite,
  ToolUseIdDedupeRewriter,
  ToolUseIdRewriteTransform,
} from './tool-use-id-stream-rewrite.js';
import type {
  ForwardLifecycleObserver,
  ForwardLifecycleFailure,
  InboundAdmissionCtx,
  InboundRejection,
  LocalRequestHandler,
  ProxyHandle,
  ProxyLogger,
  ProxyOptions,
  RecoveryRule,
  RequestTransform,
  RequestTransformCtx,
  OversizedRequestCompactor,
  ResponseObserver,
  ResponseObserverSink,
  ResponseTransform,
  RoutingDecision,
} from './types.js';

const DEFAULT_MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_INGRESS_BYTES = 64 * 1024 * 1024;

const REQUEST_TOO_LARGE_DRAIN_TIMEOUT_MS = 10 * 1000;

const UPSTREAM_SOCKET_TIMEOUT_MS = 10 * 60 * 1000;

const WEBSOCKET_UPGRADE_TIMEOUT_MS = 15 * 1000;

const WEBSOCKET_RECONNECT_INITIAL_DELAY_MS = 250;
const WEBSOCKET_RECONNECT_MAX_DELAY_MS = 5_000;
const WEBSOCKET_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const UPSTREAM_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

const LOOPBACK_BIND_MAX_ATTEMPTS = 32;
const LOOPBACK_CANDIDATE_PORT_MIN = 49152;
const LOOPBACK_CANDIDATE_PORT_MAX = 65535;
const LOOPBACK_CANDIDATE_PORT_COUNT = LOOPBACK_CANDIDATE_PORT_MAX - LOOPBACK_CANDIDATE_PORT_MIN + 1;

const FETCH_BLOCKED_PORTS = new Set<number>([
  0, 1, 7, 9, 11, 13, 15, 17, 19,
  20, 21, 22, 23, 25, 37, 42, 43,
  53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117,
  119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526,
  530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719,
  1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isFetchBlockedPort(port: number): boolean {
  return FETCH_BLOCKED_PORTS.has(port);
}

const DEBUG_REQUEST_DUMP_MAX_BYTES = 64 * 1024;

const ERROR_RESPONSE_DUMP_MAX_BYTES = 16 * 1024;
const RECOVERY_ERROR_BODY_LIMIT_BYTES = 64 * 1024;
const SSE_TERMINAL_EVENT_RE =
  /\nevent:[ \t]*(?:response\.(?:completed|failed|incomplete)|message_stop)[ \t]*(?:\r?\n|\r?$)|"type"[ \t]*:[ \t]*"(?:response\.(?:completed|failed|incomplete)|message_stop)"|\ndata:[ \t]*\[DONE\]/;
const SSE_TERMINAL_SCAN_TAIL_CHARS = 64;
const SSE_EVENT_END_RE = /\r?\n\r?\n/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_CACHED_THREADS = 1024;
const MAX_IDS_PER_THREAD = 8192;

interface ProvenWebSocketHandshake {
  readonly upstreamUrl: string;
  readonly inboundUrl: string;
  readonly requestSignature: string;
  readonly responseProtocol: string;
  readonly responseExtensions: string;
}

function webSocketRequestSignature(headers: Readonly<Record<string, string>>): string {
  return [
    headers['sec-websocket-version'] ?? '',
    headers['sec-websocket-protocol'] ?? '',
    headers['sec-websocket-extensions'] ?? '',
    headers['openai-beta'] ?? '',
  ].join('\n');
}

function createProvenWebSocketHandshake(
  upstreamUrl: string,
  inboundUrl: string,
  requestHeaders: Readonly<Record<string, string>>,
  response: IncomingMessage,
): ProvenWebSocketHandshake {
  return {
    upstreamUrl,
    inboundUrl,
    requestSignature: webSocketRequestSignature(requestHeaders),
    responseProtocol: String(response.headers['sec-websocket-protocol'] ?? ''),
    responseExtensions: String(response.headers['sec-websocket-extensions'] ?? ''),
  };
}

function rememberProvenWebSocketHandshake(
  cache: Map<string, ProvenWebSocketHandshake>,
  threadId: string,
  proof: ProvenWebSocketHandshake,
): void {
  if (!threadId) return;
  cache.delete(threadId);
  cache.set(threadId, proof);
  while (cache.size > MAX_CACHED_THREADS) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function provenWebSocketHandshakeMatchesRequest(
  proof: ProvenWebSocketHandshake,
  upstreamUrl: string,
  inboundUrl: string,
  headers: Readonly<Record<string, string>>,
): boolean {
  return proof.upstreamUrl === upstreamUrl
    && proof.inboundUrl === inboundUrl
    && proof.requestSignature === webSocketRequestSignature(headers);
}

function provenWebSocketHandshakeMatchesResponse(
  proof: ProvenWebSocketHandshake,
  response: IncomingMessage,
): boolean {
  return proof.responseProtocol === String(response.headers['sec-websocket-protocol'] ?? '')
    && proof.responseExtensions === String(response.headers['sec-websocket-extensions'] ?? '');
}

function serializeProvenWebSocketHandshake(
  headers: Readonly<Record<string, string>>,
  proof: ProvenWebSocketHandshake,
): string | null {
  const key = headers['sec-websocket-key']?.trim();
  if (!key) return null;
  const accept = createHash('sha1').update(`${key}${WEBSOCKET_ACCEPT_GUID}`).digest('base64');
  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Connection: Upgrade',
    'Upgrade: websocket',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (proof.responseProtocol) {
    lines.push(`Sec-WebSocket-Protocol: ${proof.responseProtocol}`);
  }
  if (proof.responseExtensions) {
    lines.push(`Sec-WebSocket-Extensions: ${proof.responseExtensions}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function addThreadMintedId(
  threadMintedIdCache: Map<string, Set<string>>,
  threadIdKey: string,
  id: string,
): void {
  let set = threadMintedIdCache.get(threadIdKey);
  if (!set) {
    threadMintedIdCache.delete(threadIdKey);
    threadMintedIdCache.set(threadIdKey, new Set<string>());
    set = threadMintedIdCache.get(threadIdKey);
    while (threadMintedIdCache.size > MAX_CACHED_THREADS) {
      const oldest = threadMintedIdCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      threadMintedIdCache.delete(oldest);
    }
  }
  if (set && !set.has(id)) {
    set.add(id);
    if (set.size > MAX_IDS_PER_THREAD) {
      const oldestId = set.keys().next().value as string | undefined;
      if (oldestId !== undefined) set.delete(oldestId);
    }
  }
}

interface UpstreamTarget {
  hostname: string;
  port: number;
  protocol: 'http:' | 'https:';
  basePath: string;
  baseQuery: string;
}

interface ResolvedOutboundProxy {
  target: OutboundProxyTarget;
  agent?: OutboundProxyAgent;
}

function parseUpstream(upstream: string): UpstreamTarget {
  const u = new URL(upstream);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`anthropic-compat-proxy: upstream must be http(s), got ${u.protocol}`);
  }
  return {
    hostname: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80),
    protocol: u.protocol,
    basePath: u.pathname.replace(/\/+$/, ''),
    baseQuery: u.search.slice(1),
  };
}

function formatUpstreamBase(t: UpstreamTarget): string {
  const defaultPort = t.protocol === 'https:' ? 443 : 80;
  return (
    `${t.protocol}//${t.hostname}` +
    (t.port === defaultPort ? '' : `:${t.port}`) +
    t.basePath +
    (t.baseQuery ? `?${t.baseQuery}` : '')
  );
}

function formatUpstreamBaseWithoutQuery(t: UpstreamTarget): string {
  const defaultPort = t.protocol === 'https:' ? 443 : 80;
  return (
    `${t.protocol}//${t.hostname}` +
    (t.port === defaultPort ? '' : `:${t.port}`) +
    t.basePath
  );
}

function stripUrlQuery(rawUrl: string): string {
  const idx = rawUrl.indexOf('?');
  return idx === -1 ? rawUrl : rawUrl.slice(0, idx);
}

function synthesizeUpstreamPathname(target: UpstreamTarget, routedPath: string): {
  upstreamPathname: string;
  upstreamPath: string;
} {
  const queryIndex = routedPath.indexOf('?');
  const routedPathname = queryIndex === -1 ? routedPath : routedPath.slice(0, queryIndex);
  const routedQuery = queryIndex === -1 ? '' : routedPath.slice(queryIndex + 1);
  const upstreamBasePath =
    routedPathname === '/v1' || routedPathname.startsWith('/v1/')
      ? target.basePath.replace(/\/v1$/, '')
      : target.basePath;
  const upstreamPathname =
    `${upstreamBasePath}${routedPathname.startsWith('/') ? routedPathname : '/' + routedPathname}`;
  const upstreamQuery = [target.baseQuery, routedQuery].filter(Boolean).join('&');
  const upstreamPath = upstreamQuery ? `${upstreamPathname}?${upstreamQuery}` : upstreamPathname;
  return { upstreamPathname, upstreamPath };
}

function isStrictH2KeepaliveMatch(params: {
  enabled: boolean;
  decisionH2Flag: boolean;
  method: string;
  requestDeclaredStream: boolean;
  target: UpstreamTarget;
  upstreamPathname: string;
  allowLoopbackTargetForTest: boolean;
}): boolean {
  return params.enabled
    && params.decisionH2Flag
    && params.method === 'POST'
    && params.requestDeclaredStream
    && params.target.protocol === 'https:'
    && isStrictCopilotBusinessChatCompletionsPath(params.upstreamPathname)
    && (isStrictCopilotBusinessTarget(params.target)
      || (params.allowLoopbackTargetForTest && isLoopbackHostname(params.target.hostname)));
}

function formatUpstreamOrigin(t: UpstreamTarget): string {
  return `${t.protocol}//${formatHostHeader(t.hostname, t.port, t.protocol)}`;
}

function isRetryableListenError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

function randomLoopbackPort(): number {
  return LOOPBACK_CANDIDATE_PORT_MIN + Math.floor(Math.random() * LOOPBACK_CANDIDATE_PORT_COUNT);
}

async function listenOnLoopbackPort(server: Server, host: string, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const cleanup = (): void => {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onListening = (): void => {
      cleanup();
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        const error = new Error('anthropic-compat-proxy: failed to bind loopback port');
        server.close(() => reject(error));
        return;
      }
      resolve(addr.port);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function listenOnFetchSafeLoopbackPort(
  server: Server,
  host: string,
  logger: ProxyLogger,
): Promise<number> {
  const triedPorts = new Set<number>();
  let lastRetryableError: Error | null = null;
  for (let attempt = 1; attempt <= LOOPBACK_BIND_MAX_ATTEMPTS; attempt += 1) {
    let port = randomLoopbackPort();
    while (triedPorts.has(port)) {
      port = port === LOOPBACK_CANDIDATE_PORT_MAX ? LOOPBACK_CANDIDATE_PORT_MIN : port + 1;
    }
    triedPorts.add(port);

    if (isFetchBlockedPort(port)) {
      logger.warn?.('anthropic-compat-proxy skipped Fetch-blocked loopback port candidate', {
        port,
        attempt,
      });
      continue;
    }

    try {
      return await listenOnLoopbackPort(server, host, port);
    } catch (error) {
      if (!isRetryableListenError(error)) {
        throw error;
      }
      lastRetryableError = error instanceof Error ? error : new Error(String(error));
      logger.warn?.('anthropic-compat-proxy loopback port candidate unavailable; retrying', {
        port,
        attempt,
        err: String(error),
      });
    }
  }

  throw new Error(
    `anthropic-compat-proxy: failed to bind Fetch-safe loopback port after ${LOOPBACK_BIND_MAX_ATTEMPTS} attempts` +
      (lastRetryableError === null ? '' : `; last error ${lastRetryableError.message}`),
  );
}

function respondRoutingFailure(
  res: ServerResponse,
  logger: ProxyLogger,
  reqId: number,
  status: 502 | 503,
  message: string,
  err: unknown,
  redactErrors = false,
): void {
  logger.warn?.(message, { reqId, err: redactErrors ? 'routing_failure' : String(err) });
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'proxy_error', message } }));
    return;
  }
  res.destroy(err instanceof Error ? err : new Error(String(err)));
}

function admitInbound(
  check: ProxyOptions['authorizeInbound'],
  ctx: InboundAdmissionCtx,
): InboundRejection | null {
  if (!check) return null;
  try {
    return check(ctx);
  } catch {
    return { status: 401, code: 'inbound_admission_failed', message: 'The request could not be admitted.' };
  }
}

function writeUpgradeFailure(socket: Socket, status: number, message: string): void {
  socket.once('error', () => socket.destroy());
  try {
    socket.end(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`,
      () => socket.destroy(),
    );
  } catch {
    socket.destroy();
  }
}

function shouldFallbackToHttpAfterUpgradeResponse(status: number): boolean {
  return status < 500 && status !== 401 && status !== 429;
}

function serializeResponseHead(
  res: IncomingMessage,
  opts?: {
    readonly dropHeaders?: readonly string[];
    readonly extraHeaders?: Readonly<Record<string, string>>;
  },
): string {
  const dropped = new Set((opts?.dropHeaders ?? []).map((h) => h.toLowerCase()));
  const statusLine = `HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? ''}\r\n`;
  const lines = Object.entries(res.headers)
    .flatMap(([key, value]) => {
      if (value == null || dropped.has(key.toLowerCase())) return [];
      return Array.isArray(value) ? value.map((v) => `${key}: ${v}`) : [`${key}: ${value}`];
    });
  for (const [key, value] of Object.entries(opts?.extraHeaders ?? {})) {
    lines.push(`${key}: ${value}`);
  }
  return `${statusLine}${lines.join('\r\n')}\r\n\r\n`;
}

function isSafePathOverride(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const queryIndex = value.indexOf('?');
  const pathname = queryIndex === -1 ? value : value.slice(0, queryIndex);
  const hasEncodedPathSeparator = /%(?:2f|5c)/i.test(pathname);
  const hasDotSegment = pathname
    .split('/')
    .some((segment) => {
      const normalizedDots = segment.replace(/%2e/gi, '.');
      return normalizedDots === '.' || normalizedDots === '..';
    });
  return (
    value.length >= 1
    && value.length <= 2_048
    && value.startsWith('/')
    && !value.startsWith('//')
    && !value.includes('#')
    && !value.includes('\\')
    && !/[^\u0021-\u007e]/.test(value)
    && /^\/[A-Za-z0-9\-._~%!$&()*+,;=:@/?]*$/.test(value)
    && !/%(?![0-9A-Fa-f]{2})/.test(value)
    && !hasEncodedPathSeparator
    && !hasDotSegment
  );
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function guardForwardLifecycleObserver(
  observer: ForwardLifecycleObserver | undefined,
): ForwardLifecycleObserver | null {
  if (!observer) return null;
  let started = false;
  let settled = false;
  return {
    onStart: () => {
      if (started || settled) return;
      started = true;
      observer.onStart?.();
    },
    onComplete: (status) => {
      if (!started || settled) return;
      settled = true;
      observer.onComplete?.(status);
    },
    onFailure: (failure, status) => {
      if (!started || settled) return;
      settled = true;
      observer.onFailure?.(failure, status);
    },
  };
}

function observeLocalResponse(
  observe: ResponseObserver,
  args: { res: ServerResponse; ctx: RequestTransformCtx; rawBody: Buffer; logger: ProxyLogger; reqId: number; redactErrors?: boolean },
): void {
  const { res, ctx, rawBody, logger, reqId, redactErrors = false } = args;
  let sink: ResponseObserverSink | null | undefined;
  let started = false;
  let settled = false;
  const warn = (message: string, err: unknown) =>
    logger.warn?.(message, { reqId, err: redactErrors ? 'local_response_observer_error' : (err instanceof Error ? err.message : String(err)) });
  const start = (extra?: Record<string, unknown>) => {
    if (started) return;
    started = true;
    try {
      const responseHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries({ ...res.getHeaders(), ...extra })) {
        if (value === undefined) continue;
        responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      const result = observe({
        reqId,
        method: ctx.method,
        url: ctx.url,
        upstreamBase: 'local-handler',
        status: res.statusCode,
        requestHeaders: ctx.headers,
        responseHeaders,
        requestBody: rawBody,
      }) as ResponseObserverSink | null | undefined;
      sink = result ?? undefined;
    } catch (err) {
      sink = undefined;
      warn('local responseObserver threw', err);
    }
  };
  const push = (chunk: unknown, encoding: unknown) => {
    if (!chunk || !sink?.onData) return;
    try {
      const buffer = Buffer.isBuffer(chunk) ? chunk
        : chunk instanceof Uint8Array ? Buffer.from(chunk)
        : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
      sink.onData(buffer);
    } catch (err) {
      sink = undefined;
      warn('local responseObserver onData threw', err);
    }
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    const current = sink;
    sink = undefined;
    try { current?.onEnd?.(); } catch (err) { warn('local responseObserver onEnd threw', err); }
  };
  const fail = (err: Error) => {
    if (settled) return;
    settled = true;
    const current = sink;
    sink = undefined;
    try { current?.onError?.(err); } catch (thrown) { warn('local responseObserver onError threw', thrown); }
  };
  const writeHead = res.writeHead.bind(res) as (...callArgs: unknown[]) => ServerResponse;
  const write = res.write.bind(res) as (...callArgs: unknown[]) => boolean;
  const end = res.end.bind(res) as (...callArgs: unknown[]) => ServerResponse;
  res.writeHead = ((...callArgs: unknown[]) => {
    const result = writeHead(...callArgs);
    const headers = typeof callArgs[1] === 'string' ? callArgs[2] : callArgs[1];
    start(headers && typeof headers === 'object' ? headers as Record<string, unknown> : undefined);
    return result;
  }) as unknown as ServerResponse['writeHead'];
  res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    const body = typeof chunk === 'function' ? undefined : chunk;
    const cb = typeof chunk === 'function' ? chunk : callback;
    start();
    push(body, encoding);
    return write(body, encoding, cb);
  }) as unknown as ServerResponse['write'];
  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    const body = typeof chunk === 'function' ? undefined : chunk;
    const cb = typeof chunk === 'function' ? chunk : callback;
    start();
    push(body, encoding);
    finish();
    return end(body, encoding, cb);
  }) as unknown as ServerResponse['end'];
  res.once('close', () => {
    if (!res.writableEnded) fail(new Error('local handler closed before completing the response'));
  });
}

async function runLocalHandler(
  handler: LocalRequestHandler,
  args: { rawBody: Buffer; parsedBody: unknown; ctx: RequestTransformCtx; res: ServerResponse },
  logger: ProxyLogger,
  reqId: number,
  observe?: ResponseObserver,
  redactErrors = false,
): Promise<void> {
  const { res, ctx, rawBody } = args;
  if (observe) observeLocalResponse(observe, { res, ctx, rawBody, logger, reqId, redactErrors });
  try {
    await handler(args);
    if (!res.writableEnded) {
      logger.warn?.('local handler resolved without ending response; closing defensively', { reqId });
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'proxy_error', message: 'local handler produced no response' } }));
      } else {
        res.end();
      }
    }
  } catch (err) {
    logger.error?.('local handler failed', { reqId, err: redactErrors ? 'local_handler_failed' : (err instanceof Error ? err.message : String(err)) });
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'proxy_error', message: redactErrors ? 'local handler failed' : `local handler failed: ${String(err)}` } }));
    } else {
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

function collectRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const detach = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onEnd = () => {
      detach();
      const body = Buffer.concat(chunks, total);
      chunks.length = 0;
      resolve(body);
    };
    const onError = (e: Error) => {
      detach();
      chunks.length = 0;
      reject(e);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        detach();
        chunks.length = 0;
        req.pause();
        const err = new Error('REQUEST_TOO_LARGE') as Error & { receivedBytes?: number };
        err.receivedBytes = total;
        reject(err);
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function drainRequest(req: IncomingMessage): Promise<void> {
  if (req.readableEnded || req.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => resolve();
    req.once('end', done);
    req.once('close', done);
    req.once('error', done);
    req.resume();
  });
}

function respondRequestTooLarge(opts: {
  req: IncomingMessage;
  res: ServerResponse;
  logger: ProxyLogger;
  reqId: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  limitBytes: number;
  declaredBytes: number | null;
  receivedBytes: number;
  anthropicRequestErrors?: boolean;
  reason?: 'request_body_too_large' | 'attachment_recovery_storage_exhausted'
    | 'attachment_recovery_unavailable' | 'recovered_body_too_large';
}): void {
  const { req, res, logger } = opts;
  const storageExhausted = opts.reason === 'attachment_recovery_storage_exhausted';
  logger.warn?.(storageExhausted ? 'attachment recovery has insufficient temporary disk space → 507' : '✖ request body exceeds proxy limit → 413', {
    reqId: opts.reqId,
    method: opts.method,
    url: opts.url,
    threadId: selectedHeaderValue(opts.headers, DEFAULT_THREAD_ID_HEADERS) || undefined,
    limitBytes: opts.limitBytes,
    declaredBytes: opts.declaredBytes ?? undefined,
    receivedBytes: opts.receivedBytes,
  });
  const payload = Buffer.from(JSON.stringify({
    ...(opts.anthropicRequestErrors ? { type: 'error' } : {}),
    error: {
      type: opts.anthropicRequestErrors ? 'request_too_large' : 'proxy_error',
      reason: opts.reason ?? 'request_body_too_large',
      message: storageExhausted ? 'Not enough free disk space to recover this request. Free disk space and retry; the original conversation is unchanged.' : `request body too large: ${opts.declaredBytes ?? `>${opts.receivedBytes}`} bytes exceeds proxy limit of ${opts.limitBytes} bytes`,
    },
  }));
  res.writeHead(storageExhausted ? 507 : 413, {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    connection: 'close',
  });
  res.write(payload);

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(killTimer);
    res.end();
  };
  const killTimer = setTimeout(() => {
    finish();
    req.destroy();
  }, REQUEST_TOO_LARGE_DRAIN_TIMEOUT_MS);
  killTimer.unref?.();

  if (req.readableEnded) {
    finish();
  } else {
    req.once('end', finish);
    req.once('close', finish);
    req.resume();
  }
}

async function runTransforms(
  rawBody: Buffer,
  contentType: string,
  transforms: RequestTransform[],
  ctx: RequestTransformCtx,
  logger: ProxyLogger,
  preParsed?: unknown,
  redactErrors = false,
): Promise<Buffer | null> {
  if (transforms.length === 0) return null;
  if (!contentType.toLowerCase().startsWith('application/json')) return null;

  let parsed: unknown = preParsed;
  if (preParsed === undefined) {
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch (err) {
      logger.warn?.('json parse failed, falling back to passthrough', { err: redactErrors ? 'json_parse_failed' : String(err) });
      return null;
    }
  }

  let current: unknown = parsed;
  let mutated = false;
  for (const t of transforms) {
    try {
      const raw = t(current, ctx);
      const next = isPromiseLike<unknown | null>(raw) ? await raw : raw;
      if (next !== null && next !== undefined) {
        current = next;
        mutated = true;
      }
    } catch (err) {
      if (t.errorMode === 'reject-request') throw err;
      logger.warn?.('transform threw, skipping it', { err: redactErrors ? 'transform_failed' : String(err) });
    }
  }

  if (!mutated) return null;
  try {
    return Buffer.from(JSON.stringify(current), 'utf8');
  } catch (err) {
    logger.error?.('re-serialize failed, falling back to passthrough', { err: redactErrors ? 'reserialize_failed' : String(err) });
    return null;
  }
}

function flattenRequestHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding' || lk === 'content-length') continue;
    if (Array.isArray(v)) out[lk] = v.join(', ');
    else if (v != null) out[lk] = String(v);
  }
  return out;
}

function flattenResponseHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
    else if (v != null) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function extractBodyModel(body: Buffer): string {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const model = (parsed as Record<string, unknown>).model;
      if (typeof model === 'string') return model;
    }
  } catch { }
  return '';
}

function extractErrorType(buf: Buffer, contentType: string): string | undefined {
  if (!contentType.toLowerCase().startsWith('application/json')) return undefined;
  if (buf.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const err = (parsed as Record<string, unknown>).error;
      if (typeof err === 'object' && err !== null && !Array.isArray(err)) {
        const t = (err as Record<string, unknown>).type;
        if (typeof t === 'string' && t.length > 0) return t;
      }
    }
  } catch { }
  return undefined;
}

function dumpBody(buf: Buffer, maxBytes: number): string {
  if (buf.length === 0) return '<empty>';
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  let text = slice.toString('utf8');
  if (!truncated) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch { }
  }
  if (truncated) {
    text += `\n... (truncated, total ${buf.length} bytes)`;
  }
  return text;
}

function decodeBodyForLog(buf: Buffer, contentEncoding: string | undefined, maxOutputLength?: number): Buffer {
  if (!contentEncoding || buf.length === 0) return buf;
  const enc = contentEncoding.toLowerCase().trim();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(buf, { maxOutputLength });
    if (enc === 'br') return brotliDecompressSync(buf, { maxOutputLength });
    if (enc === 'deflate') {
      try { return inflateSync(buf, { maxOutputLength }); } catch { return inflateRawSync(buf, { maxOutputLength }); }
    }
  } catch {
  }
  return buf;
}

function sanitizeMediaTypeForLog(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return undefined;
  const essence = first.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!essence) return undefined;
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(essence) ? essence : 'invalid';
}

function sanitizeContentEncodingForLog(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof first !== 'string') return undefined;
  const normalized = first.trim().toLowerCase();
  if (!normalized) return undefined;
  return /^(?:identity|gzip|x-gzip|deflate|br|zstd)(?:\s*,\s*(?:identity|gzip|x-gzip|deflate|br|zstd))*$/.test(normalized)
    ? normalized
    : 'other';
}

interface UpstreamForwardRequestHandle {
  readonly reusedSocket: boolean;
  on(event: 'response', listener: (res: IncomingMessage | H2IncomingResponseLike) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'timeout', listener: () => void): unknown;
  destroy(error?: Error): unknown;
  end(body?: Buffer): unknown;
  hasDoneSeen?: () => boolean;
  completeTransport?: (options?: {
    doneSeen?: boolean;
    earlyClientCloseAfterDone?: boolean;
    proxyStoppedErrorBody?: boolean;
  }) => void;
  completeAfterDone?: () => void;
  failInvalidResponse?: (reason: string) => void;
}

interface ForwardH2KeepaliveState {
  readonly client: H2KeepaliveClient;
  readonly allowLoopbackTargetForTest: boolean;
  readonly mode: 'eligible' | 'locked-h2' | 'locked-h1';
  readonly proxyRecoveryRetries: number;
  readonly suppressBodyLogs: boolean;
  readonly fallbackAlpn?: string;
  readonly prepared?: H2PreparedHandle;
}

function forward(
  target: UpstreamTarget,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer,
  clientRes: ServerResponse,
  logger: ProxyLogger,
  recoveryRules: readonly RecoveryRule[],
  reqId: number,
  canRetry = true,
  overrideTarget?: UpstreamTarget,
  headerOverride?: Record<string, string>,
  headerDelete?: readonly string[],
  responseObserver?: ResponseObserver,
  transformResponse?: ResponseTransform,
  rewriteErrorResponse?: ProxyOptions['rewriteErrorResponse'],
  clientModel = '',
  outboundProxy?: ResolvedOutboundProxy,
  pathOverride?: string,
  responseToolUseIds?: Set<string> | null,
  threadMintedIdCache?: Map<string, Set<string>> | null,
  requestDeclaredStream = false,
  beforeRetry?: () => Promise<boolean>,
  forwardLifecycle?: ForwardLifecycleObserver | null,
  recoverUpstreamOversized?: (body: Buffer, signal: AbortSignal, error: () => RequestSizeError) => Promise<Buffer | null>,
  recoverRequestSize?: (body: Buffer, error: ReturnType<typeof classifyRequestSizeError>, signal: AbortSignal, ctx?: RequestTransformCtx) => Promise<Buffer | null>,
  requestContext?: RequestTransformCtx,
  h2KeepaliveState?: ForwardH2KeepaliveState,
): void {
  const notifyForwardLifecycle = (notify: () => void): void => {
    try {
      notify();
    } catch {
    }
  };
  if (clientRes.destroyed) {
    h2KeepaliveState?.prepared?.cancel();
    if (forwardLifecycle?.onFailure) {
      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
    }
    logger.info?.('client already disconnected — skipping upstream forward', {
      reqId,
      method,
      path: h2KeepaliveState?.suppressBodyLogs ? stripUrlQuery(path) : path,
    });
    return;
  }
  const actualTarget = overrideTarget ?? target;
  let actualHeaders = headerOverride ? { ...headers, ...headerOverride } : headers;
  if (headerDelete && headerDelete.length > 0) {
    if (actualHeaders === headers) actualHeaders = { ...headers };
    const toDelete = new Set(headerDelete.map((h) => h.toLowerCase()));
    for (const key of Object.keys(actualHeaders)) {
      if (toDelete.has(key.toLowerCase())) delete actualHeaders[key];
    }
  }
  if (h2KeepaliveState) {
    if (actualHeaders === headers) actualHeaders = { ...headers };
    for (const key of Object.keys(actualHeaders)) {
      if (key.toLowerCase() === 'proxy-authorization') delete actualHeaders[key];
    }
    if (h2KeepaliveState.mode === 'locked-h1') {
      for (const key of Object.keys(actualHeaders)) {
        if (key.toLowerCase() === 'accept-encoding') delete actualHeaders[key];
      }
      actualHeaders['accept-encoding'] = 'identity';
    }
  }
  const reqFn = actualTarget.protocol === 'https:' ? httpsRequest : httpRequest;
  const routedPath = pathOverride ?? path;
  const { upstreamPathname, upstreamPath } = synthesizeUpstreamPathname(actualTarget, routedPath);

  const h2TargetEligible = Boolean(
    h2KeepaliveState
    && h2KeepaliveState.mode !== 'locked-h1'
    && isStrictH2KeepaliveMatch({
      enabled: true,
      decisionH2Flag: true,
      method,
      requestDeclaredStream,
      target: actualTarget,
      upstreamPathname,
      allowLoopbackTargetForTest: h2KeepaliveState.allowLoopbackTargetForTest,
    }),
  );

  if (h2TargetEligible && h2KeepaliveState && !h2KeepaliveState.prepared) {
    if (forwardLifecycle?.onStart) {
      notifyForwardLifecycle(() => forwardLifecycle.onStart?.());
    }
    const prepareAbort = new AbortController();
    const onPrepareClientClose = (): void => {
      if (!clientRes.writableEnded) prepareAbort.abort();
    };
    clientRes.once('close', onPrepareClientClose);
    const prepareStartedAt = Date.now();
    void h2KeepaliveState.client.prepare({
      reqId,
      hostname: actualTarget.hostname,
      port: actualTarget.port,
      outboundProxy: outboundProxy?.target ?? null,
      signal: prepareAbort.signal,
    }).then(async (prepared) => {
      clientRes.off('close', onPrepareClientClose);
      const cancelPrepared = (): void => {
        if (prepared.kind === 'h2') prepared.cancel();
      };
      if (clientRes.destroyed || clientRes.writableEnded || prepareAbort.signal.aborted) {
        cancelPrepared();
        if (forwardLifecycle?.onFailure) {
          notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
        }
        return;
      }
      if (beforeRetry) {
        let allowed = false;
        try {
          allowed = await beforeRetry();
        } catch {
          cancelPrepared();
          const counters = h2KeepaliveState.client.getCounters();
          logger.error?.('h2 keepalive dispatch revalidation failed', {
            reqId,
            alpn: prepared.alpn,
            stage: 'auth' as H2KeepaliveErrorStage,
            reason: 'dispatch_revalidation_error' as H2KeepaliveErrorCode,
            elapsedMs: Date.now() - prepareStartedAt,
            proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
            proxyRecoveryRetryTotal: counters.proxyRecoveryRetryTotal,
            transportCompletedCount: counters.transportCompletedCount,
            transportAttemptedCount: counters.transportAttemptedCount,
          });
          if (forwardLifecycle?.onFailure) {
            notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
              clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-error',
            ));
          }
          if (!clientRes.headersSent && !clientRes.destroyed && !clientRes.writableEnded) {
            clientRes.writeHead(503, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'retry-after': '1',
            });
            clientRes.end(JSON.stringify({
              error: { type: 'proxy_error', code: 'dispatch_revalidation_error', message: 'dispatch revalidation failed' },
            }));
          }
          return;
        }
        if (!allowed || clientRes.destroyed || clientRes.writableEnded) {
          cancelPrepared();
          if (forwardLifecycle?.onFailure) {
            notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
              clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-rejected',
            ));
          }
          return;
        }
      }
      if (prepared.kind === 'fallback') {
        if (h2KeepaliveState.mode === 'locked-h2') {
          const lockErr = new H2KeepaliveTransportError({ stage: 'tls', code: 'alpn_not_h2' });
          logger.error?.('h2 keepalive locked retry failed ALPN negotiation', {
            reqId,
            alpn: prepared.alpn,
            stage: lockErr.stage,
            reason: lockErr.code,
            elapsedMs: Date.now() - prepareStartedAt,
            proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
          });
          if (forwardLifecycle?.onFailure) {
            notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('request-error'));
          }
          if (!clientRes.headersSent && !clientRes.destroyed && !clientRes.writableEnded) {
            clientRes.writeHead(502, { 'content-type': 'application/json' });
            clientRes.end(JSON.stringify({
              error: { type: 'proxy_error', code: lockErr.code, message: lockErr.message },
            }));
          }
          return;
        }
        logger.info?.('h2 keepalive fallback to http/1.1', {
          reqId,
          alpn: prepared.alpn,
          fallbackFromH2: true,
          fallbackProtocol: 'http/1.1',
          reason: prepared.code,
          proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
        });
        forward(
          target, method, path, headers, body, clientRes, logger,
          recoveryRules, reqId, canRetry, overrideTarget, headerOverride,
          headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
          outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
          requestDeclaredStream, beforeRetry, forwardLifecycle,
          recoverUpstreamOversized, recoverRequestSize, requestContext,
          { ...h2KeepaliveState, mode: 'locked-h1', fallbackAlpn: prepared.alpn, prepared: undefined },
        );
        return;
      }
      forward(
        target, method, path, headers, body, clientRes, logger,
        recoveryRules, reqId, canRetry, overrideTarget, headerOverride,
        headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
        outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
        requestDeclaredStream, beforeRetry, forwardLifecycle,
        recoverUpstreamOversized, recoverRequestSize, requestContext,
        { ...h2KeepaliveState, mode: 'locked-h2', prepared },
      );
    }, (rawErr: unknown) => {
      clientRes.off('close', onPrepareClientClose);
      const err = rawErr instanceof H2KeepaliveTransportError
        ? rawErr
        : new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' });
      if (clientRes.destroyed || clientRes.writableEnded || err.code === 'h2_cancelled') {
        if (forwardLifecycle?.onFailure) {
          notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
        }
        return;
      }
      const counters = h2KeepaliveState.client.getCounters();
      logger.error?.('h2 keepalive upstream prepare failed', {
        reqId,
        alpn: 'none',
        fallbackFromH2: false,
        stage: err.stage,
        reason: err.code,
        ...(err.errnoCode ? { errorCode: err.errnoCode } : {}),
        elapsedMs: Date.now() - prepareStartedAt,
        proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
        proxyRecoveryRetryTotal: counters.proxyRecoveryRetryTotal,
        transportCompletedCount: counters.transportCompletedCount,
        transportAttemptedCount: counters.transportAttemptedCount,
      });
      if (forwardLifecycle?.onFailure) {
        notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('request-error'));
      }
      if (!clientRes.headersSent && !clientRes.destroyed && !clientRes.writableEnded) {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({
          error: { type: 'proxy_error', code: err.code, message: err.message },
        }));
      }
    });
    return;
  }

  const nextH2RetryState = (): ForwardH2KeepaliveState | undefined => {
    if (!h2KeepaliveState) return undefined;
    h2KeepaliveState.client.noteProxyRecoveryRetry();
    return {
      ...h2KeepaliveState,
      prepared: undefined,
      proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries + 1,
    };
  };

  const bodyBytes = body.length;
  let pendingBody: Buffer | undefined = body;
  let activeRecoverOversized = recoverUpstreamOversized;
  let activeRecoverSize = recoverRequestSize;
  let activeBeforeRetry = beforeRetry;
  const releaseRetryClosures = (): void => {
    activeRecoverOversized = undefined;
    activeRecoverSize = undefined;
    activeBeforeRetry = undefined;
  };
  const releasePendingBody = (): void => {
    pendingBody = undefined;
    releaseRetryClosures();
  };

  const preparedH2 = h2KeepaliveState?.prepared;
  let upstreamReq: UpstreamForwardRequestHandle;
  if (preparedH2 && h2KeepaliveState) {
    upstreamReq = preparedH2.dispatch({
      reqId,
      method,
      authority: formatHostHeader(actualTarget.hostname, actualTarget.port, actualTarget.protocol),
      path: upstreamPath,
      headers: actualHeaders,
      body,
      proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
    }) as UpstreamForwardRequestHandle;
  } else {
    const upstreamOptions: RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamilyAttemptTimeout'> = {
      hostname: actualTarget.hostname,
      port: actualTarget.port,
      method,
      path: upstreamPath,
      headers: {
        ...actualHeaders,
        host: formatHostHeader(actualTarget.hostname, actualTarget.port, actualTarget.protocol),
        'content-length': String(bodyBytes),
      },
      timeout: UPSTREAM_SOCKET_TIMEOUT_MS,
      autoSelectFamilyAttemptTimeout: UPSTREAM_CONNECT_ATTEMPT_TIMEOUT_MS,
    };
    if (outboundProxy) {
      if (outboundProxy.target.kind === 'socks5') {
        upstreamOptions.agent = outboundProxy.agent;
      } else if (actualTarget.protocol === 'https:') {
        upstreamOptions.agent = outboundProxy.agent;
      } else {
        upstreamOptions.hostname = outboundProxy.target.hostname;
        upstreamOptions.port = outboundProxy.target.port;
        upstreamOptions.path = `http://${formatAuthority(actualTarget.hostname, actualTarget.port)}${upstreamPath}`;
        if (outboundProxy.target.authHeader) {
          (upstreamOptions.headers as Record<string, string>)['proxy-authorization'] = outboundProxy.target.authHeader;
        }
      }
    }
    upstreamReq = reqFn(upstreamOptions) as UpstreamForwardRequestHandle;
  }
  const upstreamStartedAt = Date.now();
  const trackH1FallbackTelemetry = Boolean(h2KeepaliveState && h2KeepaliveState.mode === 'locked-h1');
  if (trackH1FallbackTelemetry && h2KeepaliveState) {
    h2KeepaliveState.client.noteTransportAttempt();
  }
  let h1FallbackHeadersAt: number | null = null;
  let h1FallbackLastActivityAt = upstreamStartedAt;
  let h1FallbackMaxSilenceMs = 0;
  let h1FallbackPreHeaderSilenceMs: number | null = null;
  let h1FallbackResponseStatus: number | null = null;
  let h1FallbackResponseBytes = 0;
  let h1FallbackLastChunkAt: number | null = null;
  let h1FallbackTerminalLogged = false;
  const zeroPingStats = { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 };
  const logH1FallbackTerminal = (
    outcome: 'completed' | 'failed' | 'cancelled',
    detail: {
      status: number | null;
      bytes: number;
      lastChunkAt: number | null;
      stage?: H2KeepaliveErrorStage;
      reason?: string;
      errorCode?: string;
      doneSeen?: boolean;
      earlyClientCloseAfterDone?: boolean;
    },
  ): void => {
    if (!trackH1FallbackTelemetry || !h2KeepaliveState || h1FallbackTerminalLogged) return;
    h1FallbackTerminalLogged = true;
    const closedAt = Date.now();
    if (outcome === 'completed' && detail.status !== null && detail.status >= 200 && detail.status < 300) {
      h2KeepaliveState.client.noteTransportCompleted();
    }
    const summary = h2KeepaliveState.client.buildTransportSummary({
      reqId,
      alpn: h2KeepaliveState.fallbackAlpn ?? 'none',
      fallbackFromH2: true,
      status: detail.status,
      bytes: detail.bytes,
      startedAt: upstreamStartedAt,
      headersAt: h1FallbackHeadersAt,
      preHeaderSilenceMs: h1FallbackPreHeaderSilenceMs,
      maxSilenceMs: h1FallbackMaxSilenceMs,
      lastChunkAt: detail.lastChunkAt,
      closedAt,
      stats: zeroPingStats,
      proxyRecoveryRetries: h2KeepaliveState.proxyRecoveryRetries,
    });
    if (outcome === 'completed') {
      logger.info?.('h2 keepalive fallback http/1.1 transport completed', {
        ...summary,
        ...(detail.doneSeen !== undefined ? { doneSeen: detail.doneSeen } : {}),
        ...(detail.earlyClientCloseAfterDone ? { earlyClientCloseAfterDone: true } : {}),
      });
    } else if (outcome === 'cancelled') {
      logger.info?.('h2 keepalive fallback http/1.1 transport cancelled', {
        ...summary,
        reason: detail.reason ?? 'client_cancelled',
      });
    } else {
      logger.error?.('h2 keepalive fallback http/1.1 transport failed', {
        ...summary,
        stage: detail.stage ?? 'h1_fallback',
        reason: detail.reason ?? 'h2_tls_closed',
        ...(detail.errorCode ? { errorCode: detail.errorCode } : {}),
      });
    }
  };
  if (forwardLifecycle?.onStart) {
    notifyForwardLifecycle(() => forwardLifecycle.onStart?.());
  }

  let clientAborted = false;
  let proxyDestroyedClient = false;
  let upstreamFailureHandled = false;
  let upstreamResponseTerminal: 'end' | 'error' | 'aborted' | 'close' | 'client-aborted' | null = null;
  let failActiveResponse: ((err: unknown) => void) | null = null;
  let completeAfterTerminalSseEvent: (() => boolean) | null = null;
  const pendingResponseTransforms = new Set<Transform>();

  const finishClientAfterUpstreamFailure = (
    err: Error,
    message = `upstream stream error: ${String(err)}`,
    code?: string,
  ): boolean => {
    if (
      clientAborted ||
      proxyDestroyedClient ||
      upstreamFailureHandled ||
      clientRes.destroyed ||
      clientRes.writableEnded
    ) {
      return false;
    }
    upstreamFailureHandled = true;
    proxyDestroyedClient = true;
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({
        error: { type: 'proxy_error', ...(code ? { code } : {}), message },
      }));
    } else {
      clientRes.destroy(err);
    }
    return true;
  };

  clientRes.on('close', () => {
    if (proxyDestroyedClient || upstreamResponseTerminal === 'end' || clientRes.writableEnded) {
      releasePendingBody();
      return;
    }
    if (completeAfterTerminalSseEvent?.()) {
      releasePendingBody();
      if (upstreamReq.completeAfterDone) {
        upstreamReq.completeAfterDone();
      } else {
        upstreamReq.destroy();
      }
      return;
    }
    clientAborted = true;
    releasePendingBody();
    if (upstreamResponseTerminal === null) upstreamResponseTerminal = 'client-aborted';
    if (trackH1FallbackTelemetry) {
      logH1FallbackTerminal('cancelled', {
        status: h1FallbackResponseStatus,
        bytes: h1FallbackResponseBytes,
        lastChunkAt: h1FallbackLastChunkAt,
        reason: 'client_cancelled',
      });
    }
    if (forwardLifecycle?.onFailure) {
      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
    }
    logger.info?.('client disconnected mid-response — aborting upstream request', {
      reqId,
      method,
      path: upstreamPathname,
    });
    upstreamReq.destroy(new Error('client aborted before response completed'));
  });

  const handleUpstreamResponse = (upstreamRes: IncomingMessage | H2IncomingResponseLike, skipRecovery = false): void => {
    if (clientAborted || upstreamFailureHandled || clientRes.destroyed || upstreamResponseTerminal === 'client-aborted') {
      upstreamRes.resume();
      return;
    }
    if (trackH1FallbackTelemetry && h1FallbackHeadersAt === null) {
      const now = Date.now();
      h1FallbackHeadersAt = now;
      h1FallbackPreHeaderSilenceMs = Math.max(0, now - upstreamStartedAt);
      h1FallbackMaxSilenceMs = Math.max(h1FallbackMaxSilenceMs, h1FallbackPreHeaderSilenceMs);
      h1FallbackLastActivityAt = now;
    }

    const respHeaders: Record<string, string | string[]> = {};
    const status = upstreamRes.statusCode ?? 502;
    if (trackH1FallbackTelemetry) h1FallbackResponseStatus = status;
    const stripMatched2xxContentLength = Boolean(h2KeepaliveState && status >= 200 && status < 300);
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'transfer-encoding') continue;
      if (stripMatched2xxContentLength && lower === 'content-length') continue;
      if (v !== undefined) respHeaders[k] = v;
    }
    let rewrite: ReturnType<NonNullable<ProxyOptions['rewriteErrorResponse']>> = null;
    if (rewriteErrorResponse && status >= 400 && !skipRecovery) {
      try {
        rewrite = rewriteErrorResponse({
          reqId,
          method,
          url: path,
          upstreamBase: formatUpstreamBase(actualTarget),
          status,
          requestHeaders: headers,
          outboundHeaders: actualHeaders,
          responseHeaders: flattenResponseHeaders(upstreamRes.headers),
          requestBody: pendingBody ?? Buffer.alloc(0),
        });
      } catch {
        logger.warn?.('error response rewrite selection failed', { reqId, status });
      }
    }

    const candidateRules = skipRecovery ? [] : recoveryRules.filter((rule) =>
      (rule.statusCodes?.includes(status) ?? (status === 400 || status === 422)) &&
      rule.enabled() && (canRetry || rule.unrecoverableCode),
    );
    const boundedErrorBody = !!rewrite || status === 404 || recoveryRules.some(
      (rule) => rule.boundedErrorBody && rule.statusCodes?.includes(status),
    );
    const recoveryBodyLimit = boundedErrorBody ? RECOVERY_ERROR_BODY_LIMIT_BYTES : Infinity;
    const contentLength = Number(upstreamRes.headers['content-length']);
    const activeRules = contentLength > recoveryBodyLimit ? [] : candidateRules;
    const recover413 = status === 413 && canRetry && activeRecoverOversized;
    const recoverSize400 = status === 400 && canRetry && activeRecoverSize;
    if (recover413) {
      const currentBody = pendingBody ?? Buffer.alloc(0);
      const recoverOversizedFn = recover413;
      const beforeRetryFn = activeBeforeRetry;
      const recoveryAbort = new AbortController();
      const abortRecovery = (): void => recoveryAbort.abort();
      clientRes.once('close', abortRecovery);
      const early413Chunks: Buffer[] = [];
      upstreamRes.on('data', (chunk: Buffer) => early413Chunks.push(chunk));
      upstreamRes.once('error', () => undefined);
      upstreamRes.resume();
      setImmediate(() => {
        if (upstreamReq.completeTransport) {
          upstreamReq.completeTransport({ doneSeen: false, proxyStoppedErrorBody: true });
        } else {
          upstreamReq.destroy();
        }
      });
      void (async () => {
        let recovered: Buffer | null | undefined;
        try { recovered = await recoverOversizedFn(currentBody, recoveryAbort.signal, () => {
          const error = classifyRequestSizeError(decodeBodyForLog(Buffer.concat(early413Chunks), String(upstreamRes.headers['content-encoding'] ?? '')).toString('utf8'));
          return error.kind === 'other' ? { kind: 'request-too-large' } : error;
        }); }
        catch { recovered = undefined; }
        finally { clientRes.off('close', abortRecovery); }
        if (clientRes.destroyed || clientRes.writableEnded) { releasePendingBody(); return; }
        const early413Bytes = early413Chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        if (upstreamReq.completeTransport) {
          upstreamReq.completeTransport({ doneSeen: false, proxyStoppedErrorBody: true });
        }
        if (trackH1FallbackTelemetry) {
          logH1FallbackTerminal('completed', {
            status: 413,
            bytes: early413Bytes,
            lastChunkAt: null,
            doneSeen: false,
          });
        }
        if (recovered && !recovered.equals(currentBody)) {
          if (h2KeepaliveState) {
            if (beforeRetryFn) {
              let allowed = false;
              try {
                allowed = await beforeRetryFn();
              } catch {
                releasePendingBody();
                if (forwardLifecycle?.onFailure) {
                  notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
                    clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-error',
                  ));
                }
                logger.error?.('retry dispatch gate failed', {
                  reqId,
                  stage: 'auth',
                  reason: 'dispatch_revalidation_error',
                });
                if (!clientRes.headersSent && !clientRes.destroyed && !clientRes.writableEnded) {
                  clientRes.writeHead(503, {
                    'content-type': 'application/json',
                    'cache-control': 'no-store',
                    'retry-after': '1',
                  });
                  clientRes.end(JSON.stringify({
                    error: {
                      type: 'proxy_error',
                      code: 'dispatch_revalidation_error',
                      message: 'dispatch revalidation failed',
                    },
                  }));
                }
                return;
              }
              if (!allowed || clientRes.destroyed || clientRes.writableEnded) {
                releasePendingBody();
                if (forwardLifecycle?.onFailure) {
                  notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
                    clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-rejected',
                  ));
                }
                return;
              }
            }
          } else {
            try {
              if (beforeRetryFn && !(await beforeRetryFn())) { releasePendingBody(); return; }
            } catch {
              recovered = undefined;
            }
            if (!recovered || clientRes.destroyed || clientRes.writableEnded) { releasePendingBody(); return; }
          }
          logger.info?.('upstream 413 attachment recovery retry', {
            reqId, originalBytes: currentBody.length, recoveredBytes: recovered.length,
          });
          releasePendingBody();
          forward(
            target, method, path, headers, recovered, clientRes, logger,
            recoveryRules, reqId, false, overrideTarget, headerOverride,
            headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
            outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
            requestDeclaredStream, beforeRetryFn, forwardLifecycle,
            undefined, undefined, requestContext, nextH2RetryState(),
          );
          return;
        }
        releasePendingBody();
        const passthrough413Body = upstreamRes.readableEnded ? Buffer.concat(early413Chunks) : null;
        if (trackH1FallbackTelemetry) {
          logH1FallbackTerminal('completed', {
            status: 413,
            bytes: passthrough413Body?.length ?? 0,
            lastChunkAt: null,
            doneSeen: false,
          });
        }
        if (!clientRes.headersSent) {
          if (passthrough413Body !== null) {
            clientRes.writeHead(413, { ...respHeaders, connection: 'close' });
            clientRes.end(passthrough413Body);
          } else {
            clientRes.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
            clientRes.end(JSON.stringify({ error: { type: 'request_too_large', message: 'Upstream rejected this request as too large.' } }));
          }
        }
      })();
      return;
    }
    if (activeRules.length > 0 || recover413 || recoverSize400 || (rewrite && !(contentLength > recoveryBodyLimit))) {
      const chunks: Buffer[] = [];
      let bufferedBytes = 0;
      const failBufferedResponse = (
        reason: 'error' | 'aborted' | 'close',
        rawError?: unknown,
      ): void => {
        if (upstreamResponseTerminal !== null) return;
        upstreamResponseTerminal = reason;
        releasePendingBody();
        if (clientAborted || clientRes.destroyed) return;
        const err = rawError instanceof Error
          ? rawError
          : new Error(rawError === undefined
            ? `upstream response ${reason} before completion`
            : String(rawError));
        if (forwardLifecycle?.onFailure) {
          const failure: ForwardLifecycleFailure =
            reason === 'close' ? 'response-closed' : `response-${reason}`;
          notifyForwardLifecycle(() =>
            forwardLifecycle.onFailure?.(failure, status),
          );
        }
        if (!(preparedH2 && err instanceof H2KeepaliveTransportError)) {
          if (trackH1FallbackTelemetry) {
            logH1FallbackTerminal('failed', {
              status,
              bytes: bufferedBytes,
              lastChunkAt: null,
              stage: 'h1_fallback',
              reason,
              errorCode: (err as NodeJS.ErrnoException | null)?.code,
            });
          } else {
            logger.error?.('upstream response stream error during recovery buffering', {
              reqId,
              err: h2KeepaliveState?.suppressBodyLogs ? 'upstream_recovery_buffer_error' : String(err),
              reason,
              status,
              bytes: bufferedBytes,
            });
          }
        }
        finishClientAfterUpstreamFailure(
          err,
          err instanceof H2KeepaliveTransportError ? err.message : undefined,
          err instanceof H2KeepaliveTransportError ? err.code : undefined,
        );
      };
      failActiveResponse = (err) => failBufferedResponse('error', err);

      const onData = (chunk: Buffer) => {
        if (upstreamResponseTerminal !== null) return;
        if (bufferedBytes + chunk.length > recoveryBodyLimit) {
          upstreamRes.pause();
          upstreamRes.off('data', onData);
          upstreamRes.off('end', onEnd);
          upstreamRes.off('error', onError);
          upstreamRes.off('aborted', onAborted);
          upstreamRes.off('close', onClose);
          upstreamRes.unshift(chunk);
          for (const prefix of chunks.reverse()) upstreamRes.unshift(prefix);
          chunks.length = 0;
          handleUpstreamResponse(upstreamRes, true);
          return;
        }
        bufferedBytes += chunk.length;
        chunks.push(chunk);
      };
      const onEnd = async () => {
        if (upstreamResponseTerminal !== null) return;
        upstreamResponseTerminal = 'end';
        if (clientAborted || clientRes.destroyed || upstreamFailureHandled) return;
        const errBody = Buffer.concat(chunks, bufferedBytes);
        if (upstreamReq.completeTransport) {
          upstreamReq.completeTransport({ doneSeen: false });
        }
        if (trackH1FallbackTelemetry) {
          logH1FallbackTerminal('completed', {
            status,
            bytes: errBody.length,
            lastChunkAt: null,
            doneSeen: false,
          });
        }
        const encoding = String(upstreamRes.headers['content-encoding'] ?? '').trim().toLowerCase();
        const decodedErrBody = decodeBodyForLog(
          errBody, encoding, boundedErrorBody ? recoveryBodyLimit : undefined,
        );
        const unreadableRecoveryBody = boundedErrorBody && encoding !== '' && encoding !== 'identity' &&
          decodedErrBody === errBody;
        const decodedText = unreadableRecoveryBody ? '' : decodedErrBody.toString('utf8');
        if (status === 400 && activeRecoverSize && canRetry) {
          const currentBody = pendingBody ?? Buffer.alloc(0);
          const recoverSizeFn = activeRecoverSize;
          const beforeRetryFn = activeBeforeRetry;
          const sizeError = classifyRequestSizeError(decodedText);
          if (sizeError.kind !== 'other' && sizeError.kind !== 'unsupported-image' && sizeError.kind !== 'context-too-long') {
            const retryAbort = new AbortController();
            const abortRetry = (): void => retryAbort.abort();
            clientRes.once('close', abortRetry);
            let recovered: Buffer | null = null;
            try { recovered = await recoverSizeFn(currentBody, sizeError, retryAbort.signal, requestContext); }
            catch { recovered = null; }
            finally { clientRes.off('close', abortRetry); }
            if (clientRes.destroyed || clientRes.writableEnded) { releasePendingBody(); return; }
            if (recovered && !recovered.equals(currentBody)) {
              if (h2KeepaliveState) {
                if (beforeRetryFn) {
                  let allowed = false;
                  try {
                    allowed = await beforeRetryFn();
                  } catch {
                    releasePendingBody();
                    if (forwardLifecycle?.onFailure) {
                      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
                        clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-error',
                      ));
                    }
                    logger.error?.('retry dispatch gate failed', {
                      reqId,
                      stage: 'auth',
                      reason: 'dispatch_revalidation_error',
                    });
                    if (!clientRes.headersSent && !clientRes.destroyed && !clientRes.writableEnded) {
                      clientRes.writeHead(503, {
                        'content-type': 'application/json',
                        'cache-control': 'no-store',
                        'retry-after': '1',
                      });
                      clientRes.end(JSON.stringify({
                        error: {
                          type: 'proxy_error',
                          code: 'dispatch_revalidation_error',
                          message: 'dispatch revalidation failed',
                        },
                      }));
                    }
                    return;
                  }
                  if (!allowed || clientRes.destroyed || clientRes.writableEnded) {
                    releasePendingBody();
                    if (forwardLifecycle?.onFailure) {
                      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
                        clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-rejected',
                      ));
                    }
                    return;
                  }
                }
              } else {
                try { if (beforeRetryFn && !(await beforeRetryFn())) { releasePendingBody(); return; } }
                catch { recovered = null; }
              }
            }
            if (recovered && !recovered.equals(currentBody)) {
              logger.info?.('upstream request size recovery retry', {
                reqId, originalBytes: currentBody.length, recoveredBytes: recovered.length, reason: sizeError.kind,
              });
              releasePendingBody();
              forward(
                target, method, path, headers, recovered, clientRes, logger,
                recoveryRules, reqId, false, overrideTarget, headerOverride,
                headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
                outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
                requestDeclaredStream, beforeRetryFn, forwardLifecycle,
                undefined, undefined, requestContext, nextH2RetryState(),
              );
              return;
            }
          }
        }
        const currentBody = pendingBody ?? Buffer.alloc(0);
        const beforeRetryFn = activeBeforeRetry;
        for (const [matchedIndex, rule] of activeRules.entries()) {
          if (!canRetry) break;
          if (!rule.matches(decodedText)) continue;
          const stripped = rule.strip(currentBody, decodedText);
          if (!stripped) continue;
          let retryBody = stripped;
          const appliedRules: RecoveryRule[] = [rule];
          if (rule.allowExtraRules !== false) {
            for (const [extraIndex, extraRule] of activeRules.entries()) {
              if (extraIndex === matchedIndex) continue;
              if (extraRule.applyOnUnmatchedRetry === false) continue;
              const extraStripped = extraRule.strip(retryBody);
              if (!extraStripped) continue;
              retryBody = extraStripped;
              appliedRules.push(extraRule);
            }
          }
          logger.info?.(`◀ upstream ${status} [${rule.id}] → 透明重试 (strip + 重发)`, {
            reqId,
            ruleId: rule.id,
            appliedRuleIds: appliedRules.map((r) => r.id),
            originalBytes: currentBody.length,
            strippedBytes: retryBody.length,
          });
          const threadId = selectedHeaderValue(headers, rule.threadIdHeaders ?? DEFAULT_THREAD_ID_HEADERS);
          if (threadId) {
            for (const appliedRule of appliedRules) {
              const model = appliedRule.useUpstreamModel
                ? extractBodyModel(currentBody)
                : clientModel || extractBodyModel(currentBody);
              if (model) appliedRule.onRetry?.(threadId, model, formatUpstreamBase(actualTarget));
            }
          }
          releasePendingBody();
          const retry = (): void => {
            forward(
              target,
              method,
              path,
              headers,
              retryBody,
              clientRes,
              logger,
              rule.followUpRule ? [rule.followUpRule] : recoveryRules,
              reqId,
              rule.followUpRule !== undefined,
              overrideTarget,
              headerOverride,
              headerDelete,
              responseObserver,
              transformResponse,
              rewriteErrorResponse,
              clientModel,
              outboundProxy,
              pathOverride,
              responseToolUseIds,
              threadMintedIdCache,
              requestDeclaredStream,
              beforeRetryFn,
              forwardLifecycle,
              undefined,
              undefined,
              requestContext,
              nextH2RetryState(),
            );
          };
          if (!beforeRetryFn) {
            retry();
            return;
          }
          const onRetryClientClose = (): void => {
            if (clientRes.writableEnded) return;
            if (forwardLifecycle?.onFailure) {
              notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
            }
          };
          clientRes.once('close', onRetryClientClose);
          void beforeRetryFn().then((proceed) => {
            clientRes.off('close', onRetryClientClose);
            if (!proceed) {
              if (forwardLifecycle?.onFailure) {
                notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('retry-rejected'));
              }
              return;
            }
            if (clientRes.destroyed) {
              if (forwardLifecycle?.onFailure) {
                notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
              }
              return;
            }
            retry();
          }).catch(() => {
            clientRes.off('close', onRetryClientClose);
            if (forwardLifecycle?.onFailure) {
              notifyForwardLifecycle(() => forwardLifecycle.onFailure?.(
                clientRes.destroyed && !clientRes.writableEnded ? 'client-aborted' : 'retry-error',
              ));
            }
            logger.error?.('retry dispatch gate failed', {
              reqId,
              ...(h2KeepaliveState ? { stage: 'auth', reason: 'dispatch_revalidation_error' } : {}),
            });
            if (clientRes.destroyed || clientRes.headersSent) return;
            clientRes.writeHead(503, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'retry-after': '1',
            });
            clientRes.end(JSON.stringify({
              error: {
                type: 'proxy_error',
                ...(h2KeepaliveState ? { code: 'dispatch_revalidation_error' } : {}),
                message: 'dispatch revalidation failed',
              },
            }));
          });
          return;
        }
        if (responseObserver) {
          try {
            const sink = responseObserver({
              reqId,
              method,
              url: path,
              upstreamBase: formatUpstreamBase(actualTarget),
              status,
              requestHeaders: headers,
              outboundHeaders: actualHeaders,
              responseHeaders: flattenResponseHeaders(upstreamRes.headers),
              requestBody: currentBody,
            }) ?? null;
            sink?.onData?.(errBody);
            sink?.onEnd?.();
          } catch (err) {
            logger.warn?.('responseObserver threw on buffered recovery response', {
              reqId,
              err: h2KeepaliveState?.suppressBodyLogs ? 'response_observer_error' : String(err),
            });
          }
        }
        const errorType = h2KeepaliveState?.suppressBodyLogs
          ? undefined
          : extractErrorType(decodedErrBody, String(upstreamRes.headers['content-type'] ?? ''));
        const baseCtx: Record<string, unknown> = {
          reqId,
          status,
          contentType: h2KeepaliveState?.suppressBodyLogs
            ? sanitizeMediaTypeForLog(upstreamRes.headers['content-type'])
            : upstreamRes.headers['content-type'],
          bytes: errBody.length,
        };
        if (errorType) baseCtx.errorType = errorType;
        if (logger.isDebugEnabled?.() && !h2KeepaliveState?.suppressBodyLogs) {
          baseCtx.body = dumpBody(decodedErrBody, ERROR_RESPONSE_DUMP_MAX_BYTES);
        }
        logger.warn?.('◀ upstream response (non-2xx)', baseCtx);
        if (forwardLifecycle?.onComplete) {
          notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
        }
        const recoveryCode = activeRules
          .filter((rule) => rule.matches(decodedText))
          .map((rule) => rule.unrecoverableCode?.(currentBody))
          .find((code) => !!code);
        releasePendingBody();
        if (recoveryCode) {
          delete respHeaders['content-encoding'];
          delete respHeaders['content-length'];
          respHeaders['content-type'] = 'application/json';
          clientRes.writeHead(status, upstreamRes.statusMessage, respHeaders);
          clientRes.end(JSON.stringify({ error: { code: recoveryCode, message: recoveryCode } }));
          return;
        }
        let replacement: Buffer | null = null;
        try {
          replacement = rewrite?.(errBody) ?? null;
        } catch {
          logger.warn?.('error response rewrite failed', { reqId, status });
        }
        if (replacement) {
          delete respHeaders['content-encoding'];
          delete respHeaders['transfer-encoding'];
          respHeaders['content-length'] = String(replacement.length);
        }
        if (!clientRes.headersSent) {
          clientRes.writeHead(status, upstreamRes.statusMessage, respHeaders);
        }
        clientRes.end(replacement ?? errBody);
      };
      const onError = (err: Error) => failBufferedResponse('error', err);
      const onAborted = () => failBufferedResponse('aborted');
      const onClose = () => {
        if (upstreamResponseTerminal !== null || upstreamRes.complete) return;
        failBufferedResponse('close');
      };
      upstreamRes.on('data', onData);
      upstreamRes.on('end', onEnd);
      upstreamRes.on('error', onError);
      upstreamRes.on('aborted', onAborted);
      upstreamRes.on('close', onClose);
      return;
    }

    releaseRetryClosures();
    let observerSink: ResponseObserverSink | null = null;
    if (responseObserver) {
      try {
        observerSink = responseObserver({
          reqId,
          method,
          url: path,
          upstreamBase: formatUpstreamBase(actualTarget),
          status,
          requestHeaders: headers,
          outboundHeaders: actualHeaders,
          responseHeaders: flattenResponseHeaders(upstreamRes.headers),
          requestBody: pendingBody ?? Buffer.alloc(0),
        }) ?? null;
      } catch (err) {
        observerSink = null;
        logger.warn?.('responseObserver threw on response start', {
          reqId,
          err: h2KeepaliveState?.suppressBodyLogs ? 'response_observer_error' : String(err),
        });
      }
    }
    if (!(transformResponse && status >= 200 && status < 300)) {
      releasePendingBody();
    }
    const observerData = (chunk: Buffer) => {
      if (!observerSink?.onData) return;
      try {
        observerSink.onData(chunk);
      } catch (err) {
        observerSink = null;
        logger.warn?.('responseObserver threw on data', {
          reqId,
          err: h2KeepaliveState?.suppressBodyLogs ? 'response_observer_error' : String(err),
        });
      }
    };
    const observerEnd = () => {
      const sink = observerSink;
      observerSink = null;
      if (!sink?.onEnd) return;
      try {
        sink.onEnd();
      } catch (err) {
        logger.warn?.('responseObserver threw on end', {
          reqId,
          err: h2KeepaliveState?.suppressBodyLogs ? 'response_observer_error' : String(err),
        });
      }
    };
    const observerError = (err: Error) => {
      const sink = observerSink;
      observerSink = null;
      if (!sink?.onError) return;
      try {
        sink.onError(err);
      } catch (observerErr) {
        logger.warn?.('responseObserver threw on error', {
          reqId,
          err: h2KeepaliveState?.suppressBodyLogs ? 'response_observer_error' : String(observerErr),
        });
      }
    };

    let totalBytes = 0;
    let lastChunkBytes = 0;
    let lastChunkAt: number | null = null;
    const failStreamingResponse = (
      reason: 'error' | 'aborted' | 'close',
      rawError?: unknown,
    ): void => {
      const isPendingTransformFailure =
        upstreamResponseTerminal === 'end' && pendingResponseTransforms.size > 0;
      if (upstreamResponseTerminal !== null && !isPendingTransformFailure) return;
      if (isPendingTransformFailure) pendingResponseTransforms.clear();
      upstreamResponseTerminal = reason;
      releasePendingBody();
      if (strictDoneDecompressor && !strictDoneDecompressor.destroyed) {
        strictDoneDecompressor.destroy();
      }
      if (clientAborted || clientRes.destroyed) return;
      const err = rawError instanceof Error
        ? rawError
        : new Error(rawError === undefined
          ? `upstream response ${reason} before completion`
          : String(rawError));
      if (forwardLifecycle?.onFailure) {
        const failure: ForwardLifecycleFailure =
          reason === 'close' ? 'response-closed' : `response-${reason}`;
        notifyForwardLifecycle(() =>
          forwardLifecycle.onFailure?.(failure, status),
        );
      }
      observerError(err);
      if (trackH1FallbackTelemetry) {
        const errorCode = err instanceof H2KeepaliveTransportError
          ? err.code
          : (err as NodeJS.ErrnoException | null)?.code;
        logH1FallbackTerminal('failed', {
          status,
          bytes: totalBytes,
          lastChunkAt,
          stage: err instanceof H2KeepaliveTransportError ? err.stage : 'h1_fallback',
          reason: err instanceof H2KeepaliveTransportError ? err.code : reason,
          errorCode: typeof errorCode === 'string' ? errorCode : undefined,
        });
      } else if (!(preparedH2 && err instanceof H2KeepaliveTransportError)) {
        logger.error?.('upstream response stream error', {
          reqId,
          method,
          path: upstreamPathname,
          status,
          err: err instanceof H2KeepaliveTransportError
            ? err.message
            : h2KeepaliveState?.suppressBodyLogs ? 'upstream_stream_error' : String(err),
          ...(err instanceof H2KeepaliveTransportError ? { stage: err.stage, errorCode: err.code } : {}),
          reason,
          bytes: totalBytes,
          lastChunkBytes,
          lastChunkAt,
        });
      }
      finishClientAfterUpstreamFailure(
        err,
        err instanceof H2KeepaliveTransportError ? err.message : undefined,
        err instanceof H2KeepaliveTransportError ? err.code : undefined,
      );
    };
    failActiveResponse = (err) => failStreamingResponse('error', err);

    const contentType = String(upstreamRes.headers['content-type'] ?? '').trim().toLowerCase();
    const isSse = contentType.startsWith('text/event-stream');
    const contentEncoding = String(upstreamRes.headers['content-encoding'] ?? '')
      .trim()
      .toLowerCase();
    const isCompressed = contentEncoding !== '' && contentEncoding !== 'identity';
    const canInferSse = requestDeclaredStream && contentType === '' && !isCompressed;
    let toolUseIdRewrite: ToolUseIdRewriteTransform | null = null;
    if (responseToolUseIds && (isSse || canInferSse) && !isCompressed) {
      delete respHeaders['content-length'];
      const streamThreadId = selectedHeaderValue(headers, STABLE_THREAD_ID_HEADERS) ?? '';
      const rewriter = new ToolUseIdDedupeRewriter(
        responseToolUseIds,
        (from, to) => {
          logger.info?.('⇄ renamed duplicate tool_use id in response stream (kimi mint collision)', {
            reqId,
            from,
            to,
          });
        },
        (observed) => {
          if (streamThreadId && threadMintedIdCache) {
            addThreadMintedId(threadMintedIdCache, streamThreadId, observed);
          }
        },
        (id) => (streamThreadId && threadMintedIdCache
          ? (threadMintedIdCache.get(streamThreadId)?.has(id) ?? false)
          : false),
      );
      toolUseIdRewrite = new ToolUseIdRewriteTransform(rewriter);
      toolUseIdRewrite.on('error', (err) => failStreamingResponse('error', err));
    }

    const requireStrictDoneOnH1Fallback = Boolean(
      trackH1FallbackTelemetry && status >= 200 && status < 300,
    );
    const useParentStrictChatDoneTracker = Boolean(
      requireStrictDoneOnH1Fallback,
    );
    const strictChatDoneTracker: ChatSseDoneTracker | null = useParentStrictChatDoneTracker
      ? createChatSseDoneTracker()
      : null;
    let strictDoneDecompressor: Transform | null = null;
    let strictDoneDecompressFailed = false;
    let strictDoneDecompressDonePromise: Promise<void> | null = null;
    let strictDoneTransform: Transform | null = null;
    if (strictChatDoneTracker && isCompressed) {
      if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
        strictDoneDecompressor = createGunzip();
      } else if (contentEncoding === 'br') {
        strictDoneDecompressor = createBrotliDecompress();
      } else if (contentEncoding === 'deflate') {
        strictDoneDecompressor = createInflate();
      } else {
        strictDoneDecompressFailed = true;
        const unsupportedErr = new H2KeepaliveTransportError({
          stage: 'h1_fallback',
          code: 'h2_invalid_response',
        });
        failStreamingResponse('error', unsupportedErr);
        upstreamReq.destroy(unsupportedErr);
        return;
      }
      if (strictDoneDecompressor) {
        strictDoneDecompressDonePromise = new Promise<void>((resolve) => {
          strictDoneDecompressor!.on('data', (decodedChunk: Buffer) => {
            strictChatDoneTracker.push(decodedChunk);
          });
          strictDoneDecompressor!.on('error', () => {
            strictDoneDecompressFailed = true;
            resolve();
            const decompressErr = new H2KeepaliveTransportError({
              stage: 'h1_fallback',
              code: 'h2_invalid_response',
            });
            if (upstreamResponseTerminal === null) {
              failStreamingResponse('error', decompressErr);
              upstreamReq.destroy(decompressErr);
            }
          });
          strictDoneDecompressor!.on('end', () => {
            strictChatDoneTracker.finish();
            resolve();
          });
        });
        strictDoneTransform = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            if (strictDoneDecompressFailed || !strictDoneDecompressor || strictDoneDecompressor.destroyed) {
              callback(new H2KeepaliveTransportError({ stage: 'h1_fallback', code: 'h2_invalid_response' }));
              return;
            }
            const dec = strictDoneDecompressor;
            const ok = dec.write(chunk);
            if (ok) {
              callback(null, chunk);
              return;
            }
            const onDrain = (): void => {
              dec.off('error', onErr);
              dec.off('close', onClose);
              callback(null, chunk);
            };
            const onErr = (): void => {
              dec.off('drain', onDrain);
              dec.off('close', onClose);
              callback(new H2KeepaliveTransportError({ stage: 'h1_fallback', code: 'h2_invalid_response' }));
            };
            const onClose = (): void => {
              dec.off('drain', onDrain);
              dec.off('error', onErr);
              callback(new H2KeepaliveTransportError({ stage: 'h1_fallback', code: 'h2_invalid_response' }));
            };
            dec.once('drain', onDrain);
            dec.once('error', onErr);
            dec.once('close', onClose);
          },
          flush(callback) {
            if (strictDoneDecompressFailed) {
              callback(new H2KeepaliveTransportError({ stage: 'h1_fallback', code: 'h2_invalid_response' }));
              return;
            }
            if (strictDoneDecompressor && strictDoneDecompressDonePromise && !strictDoneDecompressor.writableEnded) {
              strictDoneDecompressor.end();
              void strictDoneDecompressDonePromise.then(() => {
                if (strictDoneDecompressFailed) {
                  callback(new H2KeepaliveTransportError({ stage: 'h1_fallback', code: 'h2_invalid_response' }));
                } else {
                  callback();
                }
              });
              return;
            }
            callback();
          },
        });
        strictDoneTransform.on('error', (err) => failStreamingResponse('error', err));
      }
    }

    const gateStreamValidity = requestDeclaredStream && status >= 200 && status < 300;
    const STREAM_GATE_PENDING_CAP_BYTES = 64 * 1024;
    const STREAM_GATE_INFERRED_EVENT_CAP_BYTES = 8 * 1024 * 1024;
    const SSE_EVENT_MARKER_RE = /(^|\r?\n)(event|data):/;
    const SSE_PREFIX_RE = /^\uFEFF?(?:(?:|:[^\r\n]*)\r?\n)*(?:event|data):/;
    const SSE_DATA_FIELD_RE = /(?:^\uFEFF?|\r?\n)data:/;
    let streamGateCommitted = false;
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let pendingText = '';
    let inferredSseEventStart = 0;
    let inferredSseBoundarySearchOffset = 0;
    let activeResponseTransforms: Transform[] = [];
    let lastTransformEnded = true;
    let endClientAfterTransforms = false;
    const commitStreamResponse = (): void => {
      if (streamGateCommitted || upstreamFailureHandled || clientAborted || clientRes.destroyed) return;
      let responseBodyTransform: Transform | null = null;
      if (transformResponse && status >= 200 && status < 300) {
        const requestBodyForTransform = pendingBody ?? Buffer.alloc(0);
        releasePendingBody();
        try {
          responseBodyTransform = transformResponse({
            reqId,
            method,
            url: path,
            upstreamBase: formatUpstreamBase(actualTarget),
            status,
            requestHeaders: headers,
            outboundHeaders: actualHeaders,
            responseHeaders: flattenResponseHeaders(respHeaders),
            requestBody: requestBodyForTransform,
          }) ?? null;
        } catch (err) {
          upstreamResponseTerminal = 'error';
          const responseError = err instanceof Error ? err : new Error(String(err));
          observerError(responseError);
          if (trackH1FallbackTelemetry) {
            logH1FallbackTerminal('failed', {
              status,
              bytes: totalBytes,
              lastChunkAt,
              stage: 'h1_fallback',
              reason: 'response_transform_unavailable',
            });
          }
          if (h2KeepaliveState && forwardLifecycle?.onFailure) {
            notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('response-error', status));
          }
          upstreamRes.resume();
          finishClientAfterUpstreamFailure(
            responseError,
            h2KeepaliveState?.suppressBodyLogs
              ? 'upstream response cannot be adapted safely'
              : `upstream response cannot be adapted safely: ${String(err)}`,
            'response_transform_unavailable',
          );
          if (upstreamReq.failInvalidResponse) {
            upstreamReq.failInvalidResponse('response_transform_unavailable');
          }
          return;
        }
      }
      if (responseBodyTransform) {
        delete respHeaders['content-length'];
        responseBodyTransform.on('error', (err) => failStreamingResponse('error', err));
      }
      streamGateCommitted = true;
      clientRes.writeHead(status, upstreamRes.statusMessage, respHeaders);
      const responseTransforms = [strictDoneTransform, responseBodyTransform, toolUseIdRewrite]
        .filter((value): value is Transform => value !== null);
      activeResponseTransforms = responseTransforms;
      for (const transform of responseTransforms) {
        pendingResponseTransforms.add(transform);
        const settle = () => pendingResponseTransforms.delete(transform);
        transform.once('end', settle);
      }
      const dest = responseTransforms[0] ?? clientRes;
      for (const chunk of pendingChunks) dest.write(chunk);
      pendingChunks.length = 0;
      pendingText = '';
      if (responseTransforms.length > 0) {
        lastTransformEnded = false;
        const lastTransform = responseTransforms[responseTransforms.length - 1];
        lastTransform.once('end', () => {
          lastTransformEnded = true;
          if (endClientAfterTransforms && !clientRes.destroyed && !clientRes.writableEnded) {
            clientRes.end();
          }
        });
        clientRes.on('close', () => responseTransforms.forEach((transform) => transform.destroy()));
        upstreamRes.pipe(responseTransforms[0]);
        for (let index = 0; index < responseTransforms.length; index += 1) {
          const nextDest = responseTransforms[index + 1];
          if (nextDest) {
            responseTransforms[index].pipe(nextDest);
          } else if (requireStrictDoneOnH1Fallback) {
            responseTransforms[index].pipe(clientRes, { end: false });
          } else {
            responseTransforms[index].pipe(clientRes);
          }
        }
      } else if (requireStrictDoneOnH1Fallback) {
        upstreamRes.pipe(clientRes, { end: false });
      } else {
        upstreamRes.pipe(clientRes);
      }
    };
    if (!gateStreamValidity) {
      commitStreamResponse();
      if (upstreamFailureHandled) return;
    }

    const rejectInvalidStreamResponse = (code: string, detail: Record<string, unknown>): void => {
      logger.warn?.('◀ invalid success response to a streaming request → 502', {
        reqId,
        method,
        path: upstreamPathname,
        status,
        code,
        contentType: h2KeepaliveState?.suppressBodyLogs
          ? sanitizeMediaTypeForLog(upstreamRes.headers['content-type'])
          : upstreamRes.headers['content-type'],
        contentEncoding: h2KeepaliveState?.suppressBodyLogs
          ? sanitizeContentEncodingForLog(upstreamRes.headers['content-encoding'])
          : upstreamRes.headers['content-encoding'],
        ...detail,
      });
      finishClientAfterUpstreamFailure(
        new Error(`invalid streaming response (${code})`),
        `upstream returned an invalid success response to a streaming request (${code})`,
        code,
      );
    };

    const scanTerminalSseEvent = !h2KeepaliveState && (isSse || canInferSse) && !isCompressed && status >= 200 && status < 300;
    let terminalSseEventSeen = false;
    let terminalSseMarkerSeen = false;
    let terminalSseScanTail = '\n';
    const scanChunkForTerminalSseEvent = (chunk: Buffer): void => {
      if (strictChatDoneTracker) {
        if (!strictDoneDecompressor && !strictDoneDecompressFailed) {
          strictChatDoneTracker.push(chunk);
        }
        return;
      }
      if (!scanTerminalSseEvent || terminalSseEventSeen) return;
      const text = terminalSseScanTail + chunk.toString('latin1');
      let rest = text;
      if (!terminalSseMarkerSeen) {
        const match = SSE_TERMINAL_EVENT_RE.exec(text);
        if (!match) {
          terminalSseScanTail = text.slice(-SSE_TERMINAL_SCAN_TAIL_CHARS);
          return;
        }
        terminalSseMarkerSeen = true;
        rest = text.slice(match.index + match[0].length);
      }
      if (SSE_EVENT_END_RE.test(rest)) {
        terminalSseEventSeen = true;
        terminalSseScanTail = '';
        return;
      }
      terminalSseScanTail = rest.slice(-3);
    };
    completeAfterTerminalSseEvent = () => {
      const doneConfirmed = preparedH2
        ? (upstreamReq.hasDoneSeen?.() === true)
        : strictChatDoneTracker
          ? (!strictDoneDecompressFailed && strictChatDoneTracker.hasCompleteDoneEvent())
          : terminalSseEventSeen;
      if (!doneConfirmed || !streamGateCommitted || upstreamResponseTerminal !== null) return false;
      upstreamResponseTerminal = 'end';
      pendingResponseTransforms.clear();
      if (trackH1FallbackTelemetry) {
        logH1FallbackTerminal('completed', {
          status,
          bytes: totalBytes,
          lastChunkAt,
          doneSeen: true,
          earlyClientCloseAfterDone: true,
        });
      }
      observerEnd();
      logger.debug?.('client closed after terminal SSE event — releasing upstream', {
        reqId,
        method,
        path: upstreamPathname,
        status,
        bytes: totalBytes,
      });
      if (forwardLifecycle?.onComplete) {
        notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
      }
      return true;
    };

    const failInvalidMatchedStreamResponse = (code: string, destroyUpstream: boolean): void => {
      upstreamResponseTerminal = 'error';
      const invalidErr = new Error(`invalid streaming response (${code})`);
      observerError(invalidErr);
      if (trackH1FallbackTelemetry) {
        logH1FallbackTerminal('failed', {
          status,
          bytes: totalBytes,
          lastChunkAt,
          stage: 'h1_fallback',
          reason: code,
        });
      }
      if (forwardLifecycle?.onFailure) {
        notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('response-error', status));
      }
      finishClientAfterUpstreamFailure(
        invalidErr,
        `upstream returned an invalid success response to a streaming request (${code})`,
        code,
      );
      if (upstreamReq.failInvalidResponse) {
        upstreamReq.failInvalidResponse(code);
      } else if (destroyUpstream) {
        upstreamReq.destroy(invalidErr);
      }
    };

    const collectErrBody = status >= 400;
    const errBuf: Buffer[] = [];
    let errBufBytes = 0;
    upstreamRes.on('data', (chunk: Buffer) => {
      if (upstreamResponseTerminal !== null) return;
      totalBytes += chunk.length;
      lastChunkBytes = chunk.length;
      const chunkAt = Date.now();
      lastChunkAt = chunkAt;
      if (trackH1FallbackTelemetry) {
        h1FallbackResponseBytes = totalBytes;
        h1FallbackLastChunkAt = chunkAt;
        const gap = Math.max(0, chunkAt - h1FallbackLastActivityAt);
        h1FallbackMaxSilenceMs = Math.max(h1FallbackMaxSilenceMs, gap);
        h1FallbackLastActivityAt = chunkAt;
      }
      observerData(chunk);
      scanChunkForTerminalSseEvent(chunk);
      if (collectErrBody && errBufBytes < ERROR_RESPONSE_DUMP_MAX_BYTES) {
        const remain = ERROR_RESPONSE_DUMP_MAX_BYTES - errBufBytes;
        errBuf.push(chunk.length <= remain ? chunk : chunk.subarray(0, remain));
        errBufBytes += Math.min(chunk.length, remain);
      }
      if (!streamGateCommitted) {
        pendingChunks.push(chunk);
        pendingBytes += chunk.length;
        if (!isSse) {
          if (canInferSse) {
            pendingText += chunk.toString('utf8');
            const hasSsePrefix = pendingText.startsWith('event:')
              || pendingText.startsWith('data:')
              || SSE_PREFIX_RE.test(pendingText);
            if (hasSsePrefix) {
              while (true) {
                const boundary = [
                  { value: '\n\n', offset: pendingText.indexOf('\n\n', inferredSseBoundarySearchOffset) },
                  { value: '\n\r\n', offset: pendingText.indexOf('\n\r\n', inferredSseBoundarySearchOffset) },
                  { value: '\r\n\n', offset: pendingText.indexOf('\r\n\n', inferredSseBoundarySearchOffset) },
                  { value: '\r\n\r\n', offset: pendingText.indexOf('\r\n\r\n', inferredSseBoundarySearchOffset) },
                ].filter((candidate) => candidate.offset !== -1)
                  .sort((left, right) => left.offset - right.offset)[0];
                if (!boundary) {
                  inferredSseBoundarySearchOffset = Math.max(
                    inferredSseEventStart,
                    pendingText.length - 3,
                  );
                  break;
                }
                const completeEvent = pendingText.slice(inferredSseEventStart, boundary.offset);
                inferredSseEventStart = boundary.offset + boundary.value.length;
                inferredSseBoundarySearchOffset = inferredSseEventStart;
                if (SSE_DATA_FIELD_RE.test(completeEvent)) {
                  respHeaders['content-type'] = 'text/event-stream';
                  commitStreamResponse();
                  return;
                }
              }
            }
            const pendingCap = hasSsePrefix
              ? STREAM_GATE_INFERRED_EVENT_CAP_BYTES
              : STREAM_GATE_PENDING_CAP_BYTES;
            if (pendingBytes > pendingCap) {
              const code = hasSsePrefix
                ? 'sse_inference_limit_exceeded'
                : 'non_sse_stream_response';
              if (h2KeepaliveState) {
                failInvalidMatchedStreamResponse(code, true);
                return;
              }
              upstreamResponseTerminal = 'error';
              observerError(new Error(`invalid streaming response (${code})`));
              rejectInvalidStreamResponse(code, { bytes: totalBytes });
              upstreamReq.destroy(new Error(`invalid streaming response (${code})`));
              return;
            }
            if (hasSsePrefix) return;
          }
          if (pendingBytes > STREAM_GATE_PENDING_CAP_BYTES) {
            if (h2KeepaliveState) {
              failInvalidMatchedStreamResponse('non_sse_stream_response', true);
              return;
            }
            upstreamResponseTerminal = 'error';
            observerError(new Error('invalid streaming response (non_sse_stream_response)'));
            rejectInvalidStreamResponse('non_sse_stream_response', { bytes: totalBytes });
            upstreamReq.destroy(new Error('invalid streaming response (non_sse_stream_response)'));
          }
          return;
        }
        if (isCompressed) {
          commitStreamResponse();
          return;
        }
        pendingText += chunk.toString('utf8');
        if (SSE_EVENT_MARKER_RE.test(pendingText)) {
          commitStreamResponse();
        } else if (pendingBytes > STREAM_GATE_PENDING_CAP_BYTES) {
          if (h2KeepaliveState) {
            failInvalidMatchedStreamResponse('sse_without_events', true);
            return;
          }
          upstreamResponseTerminal = 'error';
          observerError(new Error('invalid streaming response (sse_without_events)'));
          rejectInvalidStreamResponse('sse_without_events', { bytes: totalBytes });
          upstreamReq.destroy(new Error('invalid streaming response (sse_without_events)'));
        }
      }
    });
    upstreamRes.on('end', () => {
      releasePendingBody();
      if (upstreamResponseTerminal !== null) return;
      if (clientAborted || clientRes.destroyed || upstreamFailureHandled) {
        upstreamResponseTerminal = 'end';
        return;
      }
      const finalizeEnd = (): void => {
        if (upstreamResponseTerminal !== null) return;
        if (clientAborted || clientRes.destroyed || upstreamFailureHandled) {
          upstreamResponseTerminal = 'end';
          return;
        }
        if (!streamGateCommitted) {
          const detail: Record<string, unknown> = { bytes: totalBytes };
          let code: string;
          if (totalBytes === 0) {
            code = 'empty_stream_response';
          } else if (isSse) {
            code = 'sse_without_events';
          } else {
            code = 'non_sse_stream_response';
            if (!h2KeepaliveState?.suppressBodyLogs) {
              const merged = Buffer.concat(pendingChunks);
              const decoded = decodeBodyForLog(merged, String(upstreamRes.headers['content-encoding'] ?? ''));
              const errorType = extractErrorType(decoded, String(upstreamRes.headers['content-type'] ?? ''));
              if (errorType) detail.errorType = errorType;
            }
          }
          if (h2KeepaliveState) {
            failInvalidMatchedStreamResponse(code, false);
            return;
          }
          upstreamResponseTerminal = 'end';
          observerEnd();
          rejectInvalidStreamResponse(code, detail);
          if (forwardLifecycle?.onComplete) {
            notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
          }
          return;
        }
        if (requireStrictDoneOnH1Fallback && strictChatDoneTracker) {
          const doneSeen = !strictDoneDecompressFailed && strictChatDoneTracker.hasCompleteDoneEvent();
          if (!doneSeen) {
            for (const transform of activeResponseTransforms) transform.destroy();
            failStreamingResponse(
              'error',
              new H2KeepaliveTransportError({
                stage: 'h1_fallback',
                code: strictDoneDecompressFailed ? 'h2_invalid_response' : 'h2_truncated_missing_done',
              }),
            );
            return;
          }
          if (activeResponseTransforms.length === 0 || lastTransformEnded) {
            if (!clientRes.destroyed && !clientRes.writableEnded) {
              clientRes.end();
            }
          } else {
            endClientAfterTransforms = true;
          }
        }
        upstreamResponseTerminal = 'end';
        const baseCtx: Record<string, unknown> = {
          reqId,
          status,
          contentType: h2KeepaliveState?.suppressBodyLogs
            ? sanitizeMediaTypeForLog(upstreamRes.headers['content-type'])
            : upstreamRes.headers['content-type'],
          bytes: totalBytes,
        };
        if (collectErrBody) {
          const merged = Buffer.concat(errBuf);
          const decoded = decodeBodyForLog(
            merged,
            String(upstreamRes.headers['content-encoding'] ?? ''),
            boundedErrorBody ? recoveryBodyLimit : undefined,
          );
          const errorType = h2KeepaliveState?.suppressBodyLogs
            ? undefined
            : extractErrorType(decoded, String(upstreamRes.headers['content-type'] ?? ''));
          if (errorType) baseCtx.errorType = errorType;
          if (logger.isDebugEnabled?.() && !h2KeepaliveState?.suppressBodyLogs) {
            if (decoded !== merged) {
              baseCtx.body = dumpBody(decoded, ERROR_RESPONSE_DUMP_MAX_BYTES);
            } else {
              baseCtx.body = totalBytes > errBufBytes
                ? merged.toString('utf8') + `\n... (truncated, total ${totalBytes} bytes)`
                : dumpBody(merged, ERROR_RESPONSE_DUMP_MAX_BYTES);
            }
          }
          logger.warn?.('◀ upstream response (non-2xx)', baseCtx);
        } else {
          logger.debug?.('◀ upstream response', baseCtx);
        }
        if (upstreamReq.completeTransport) {
          upstreamReq.completeTransport();
        }
        if (trackH1FallbackTelemetry) {
          logH1FallbackTerminal('completed', {
            status,
            bytes: totalBytes,
            lastChunkAt,
            ...(strictChatDoneTracker ? { doneSeen: strictChatDoneTracker.hasCompleteDoneEvent() } : {}),
          });
        }
        observerEnd();
        if (forwardLifecycle?.onComplete) {
          notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
        }
      };
      if (streamGateCommitted && strictDoneTransform && strictDoneDecompressDonePromise && !strictDoneDecompressFailed) {
        void strictDoneDecompressDonePromise.then(finalizeEnd);
      } else {
        if (!streamGateCommitted && strictDoneDecompressor && !strictDoneDecompressor.destroyed) {
          strictDoneDecompressor.destroy();
        }
        strictChatDoneTracker?.finish();
        finalizeEnd();
      }
    });
    upstreamRes.on('error', (err) => failStreamingResponse('error', err));
    upstreamRes.on('aborted', () => failStreamingResponse('aborted'));
    upstreamRes.on('close', () => {
      if (upstreamResponseTerminal !== null || upstreamRes.complete) return;
      failStreamingResponse('close');
    });

  };
  upstreamReq.on('response', handleUpstreamResponse);

  let requestTimedOut = false;
  upstreamReq.on('error', (err) => {
    if (
      clientAborted ||
      upstreamFailureHandled ||
      upstreamResponseTerminal === 'end' ||
      clientRes.destroyed ||
      clientRes.writableEnded
    ) return;
    if (failActiveResponse && upstreamResponseTerminal === null) {
      failActiveResponse(err);
      return;
    }
    releasePendingBody();
    if (forwardLifecycle?.onFailure) {
      notifyForwardLifecycle(() =>
        forwardLifecycle.onFailure?.(
          requestTimedOut ? 'request-timeout' : 'request-error',
        ),
      );
    }
    const errorCode = err instanceof H2KeepaliveTransportError
      ? err.code
      : (err as NodeJS.ErrnoException | null)?.code;
    if (trackH1FallbackTelemetry) {
      logH1FallbackTerminal('failed', {
        status: null,
        bytes: 0,
        lastChunkAt: null,
        stage: 'h1_fallback',
        reason: requestTimedOut ? 'connect_timeout' : 'h2_tls_closed',
        errorCode: typeof errorCode === 'string' ? errorCode : undefined,
      });
    } else if (!(preparedH2 && err instanceof H2KeepaliveTransportError)) {
      logger.error?.('upstream request failed', {
        reqId,
        err: err instanceof H2KeepaliveTransportError
          ? err.message
          : h2KeepaliveState?.suppressBodyLogs ? 'upstream_request_failed' : String(err),
        ...(typeof errorCode === 'string' ? { errorCode } : {}),
        method,
        path: upstreamPathname,
        upstreamOrigin: formatUpstreamOrigin(actualTarget),
        bodyBytes,
        reusedSocket: upstreamReq.reusedSocket,
        elapsedMs: Date.now() - upstreamStartedAt,
        ...(requestTimedOut ? { timedOut: true } : {}),
        ...(outboundProxy ? { viaProxy: outboundProxy.target.url } : {}),
      });
    }
    if (upstreamResponseTerminal === null) upstreamResponseTerminal = 'error';
    const upstreamError = err instanceof Error ? err : new Error(String(err));
    if (err instanceof H2KeepaliveTransportError) {
      finishClientAfterUpstreamFailure(err, err.message, err.code);
      return;
    }
    const failure = describeUpstreamRequestFailure(err, { viaOutboundProxy: Boolean(outboundProxy) });
    finishClientAfterUpstreamFailure(upstreamError, failure.message, failure.code);
  });

  upstreamReq.on('timeout', () => {
    requestTimedOut = true;
    upstreamReq.destroy(new Error('upstream socket timeout'));
  });

  upstreamReq.end(body);
}

function requestModelHint(body: Buffer): { model?: string } {
  const whitespace = (byte: number) => byte === 32 || byte === 9 || byte === 10 || byte === 13;
  const stringEnd = (start: number): number => {
    let end = body.indexOf(34, start + 1);
    while (end !== -1) {
      let slash = end - 1;
      while (slash > start && body[slash] === 92) slash--;
      if ((end - slash - 1) % 2 === 0) return end;
      end = body.indexOf(34, end + 1);
    }
    throw new SyntaxError('Unterminated JSON string');
  };
  let depth = 0;
  let model: string | undefined;
  for (let offset = 0; offset < body.length; offset++) {
    const byte = body[offset];
    if (byte === 34) {
      const end = stringEnd(offset);
      if (depth === 1 && end - offset <= 32) {
        let colon = end + 1;
        while (whitespace(body[colon])) colon++;
        if (body[colon] === 58) {
          const key = body.toString('utf8', offset, end + 1);
          if (key === '"model"' || (key.includes('\\') && JSON.parse(key) === 'model')) {
            let value = colon + 1;
            while (whitespace(body[value])) value++;
            model = body[value] === 34 ? JSON.parse(body.toString('utf8', value, stringEnd(value) + 1)) as string : undefined;
          }
        }
      }
      offset = end;
    } else if (byte === 123 || byte === 91) depth++;
    else if (byte === 125 || byte === 93) depth--;
  }
  return model === undefined ? {} : { model };
}

export interface ReplaySourceStoreOptions {
  readSpoolFile?: (filePath: string, options?: { signal?: AbortSignal }) => Promise<Buffer>;
  removeSpoolDir?: (dir: string) => Promise<void>;
  spoolRoot?: string;
}

const replaySpoolRoots = new WeakMap<ProxyOptions, string>();
export async function withReplaySpoolRoot<T>(opts: ProxyOptions, spoolRoot: string, run: () => Promise<T>): Promise<T> {
  replaySpoolRoots.set(opts, spoolRoot);
  try {
    return await run();
  } finally {
    replaySpoolRoots.delete(opts);
  }
}

export class ReplaySourceStore {
  private memoryBuf: Buffer | undefined;
  private spool: { dir: string; filePath: string; releaseDisk: () => void } | undefined;
  private released = false;
  private activeOps = 0;
  private cleanupPromise: Promise<void> | undefined;
  private drainPromise: Promise<void> | undefined;
  private resolveDrain: (() => void) | undefined;
  private readonly readSpoolFile: (filePath: string, options?: { signal?: AbortSignal }) => Promise<Buffer>;
  private readonly removeSpoolDir: (dir: string) => Promise<void>;
  private readonly spoolRoot: string;

  constructor(
    private readonly registry: Set<ReplaySourceStore>,
    options?: ReplaySourceStoreOptions,
  ) {
    this.readSpoolFile = options?.readSpoolFile ?? readFile;
    this.removeSpoolDir = options?.removeSpoolDir ?? ((dir) => rm(dir, { recursive: true, force: true }));
    this.spoolRoot = options?.spoolRoot ?? tmpdir();
  }

  setMemory(buf: Buffer): void {
    if (this.released || this.spool || this.memoryBuf) return;
    this.memoryBuf = buf;
  }

  async adoptSpoolFile(sourceFilePath: string, bytes: number, fallbackBuf: Buffer): Promise<void> {
    if (this.released || this.spool) return;
    this.activeOps++;
    this.registry.add(this);
    let releaseDisk: (() => void) | undefined;
    let dir: string | undefined;
    try {
      releaseDisk = await reserveAttachmentTransferDisk(bytes);
      if (this.released) { releaseDisk(); return; }
      dir = await mkdtemp(joinPath(this.spoolRoot, 'cindy-replay-'));
      const filePath = joinPath(dir, 'body.json');
      await rename(sourceFilePath, filePath);
      if (this.released) {
        await this.removeSpoolDir(dir).catch(() => undefined);
        releaseDisk();
        return;
      }
      this.memoryBuf = undefined;
      this.spool = { dir, filePath, releaseDisk };
    } catch {
      if (dir) await this.removeSpoolDir(dir).catch(() => undefined);
      releaseDisk?.();
      this.setMemory(fallbackBuf);
    } finally {
      if (!this.spool) this.registry.delete(this);
      this.finishOp();
    }
  }

  async spillIfLarge(outBody: Buffer): Promise<void> {
    if (this.released || this.spool || !this.memoryBuf) return;
    if (this.memoryBuf === outBody) {
      this.memoryBuf = undefined;
      return;
    }
    if (this.memoryBuf.length <= REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES) return;
    const buf = this.memoryBuf;
    this.activeOps++;
    this.registry.add(this);
    let releaseDisk: (() => void) | undefined;
    let dir: string | undefined;
    try {
      releaseDisk = await reserveAttachmentTransferDisk(buf.length);
      if (this.released) { releaseDisk(); return; }
      dir = await mkdtemp(joinPath(this.spoolRoot, 'cindy-replay-'));
      const filePath = joinPath(dir, 'body.json');
      await writeFile(filePath, buf, { flag: 'wx', mode: 0o600 });
      if (this.released) {
        await this.removeSpoolDir(dir).catch(() => undefined);
        releaseDisk();
        return;
      }
      this.memoryBuf = undefined;
      this.spool = { dir, filePath, releaseDisk };
    } catch {
      if (dir) await this.removeSpoolDir(dir).catch(() => undefined);
      releaseDisk?.();
    } finally {
      if (!this.spool) this.registry.delete(this);
      this.finishOp();
    }
  }

  async spillOrDiscard(outBody: Buffer): Promise<void> {
    await this.spillIfLarge(outBody);
    if (this.memoryBuf && this.memoryBuf.length > REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES) this.memoryBuf = undefined;
  }

  async read(signal?: AbortSignal): Promise<Buffer | undefined> {
    if (this.released) return undefined;
    if (this.memoryBuf) return this.memoryBuf;
    const currentSpool = this.spool;
    if (!currentSpool) return undefined;
    this.activeOps++;
    try {
      return await this.readSpoolFile(currentSpool.filePath, { signal });
    } finally {
      this.finishOp();
    }
  }

  release(): Promise<void> {
    this.released = true;
    this.memoryBuf = undefined;
    if (this.activeOps === 0) return this.cleanupSpool();
    if (!this.drainPromise) {
      this.drainPromise = new Promise<void>(resolve => { this.resolveDrain = resolve; });
    }
    return this.drainPromise;
  }

  private finishOp(): void {
    this.activeOps--;
    if (this.released && this.activeOps === 0) {
      const cleanup = this.cleanupSpool();
      if (this.resolveDrain) {
        const done = this.resolveDrain;
        this.resolveDrain = undefined;
        void cleanup.finally(done);
      }
    }
  }

  private cleanupSpool(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    const currentSpool = this.spool;
    if (!currentSpool) {
      this.registry.delete(this);
      return Promise.resolve();
    }
    this.spool = undefined;
    this.cleanupPromise = this.removeSpoolDir(currentSpool.dir)
      .catch(() => undefined)
      .finally(() => {
        currentSpool.releaseDisk();
        this.registry.delete(this);
      });
    return this.cleanupPromise;
  }
}

type RequestGuardInstance = ReturnType<NonNullable<ProxyOptions['requestGuard']>>;

function attachResponseGuard(
  res: ServerResponse,
  guard: NonNullable<RequestGuardInstance>,
  logger: ProxyLogger,
  reqId: number,
  shouldRedactErrors: () => boolean,
): void {
  installResponseGuard(
    res,
    () => (res.statusCode >= 400
      ? new PassThrough()
      : guard.response(res.getHeaders())),
    error => {
      logger.warn?.('response guard rejected upstream payload', {
        reqId,
        err: shouldRedactErrors() ? 'response_guard_error' : String(error),
      });
    },
  );
}

interface TransformSettlement {
  markResponseSettled(): void;
  setTransformsCompleted(completed: boolean): void;
  markRedactSensitiveLogs(): void;
  shouldRedactSensitiveLogs(): boolean;
  notify(): void;
}

function createTransformSettlement(
  transforms: readonly RequestTransform[],
  reqId: number,
  logger: ProxyLogger,
): TransformSettlement {
  let responseSettled = false;
  let transformsCompleted = false;
  let transformSettlementNotified = false;
  let redactSensitiveLogs = false;
  const notify = (): void => {
    if (!responseSettled || !transformsCompleted || transformSettlementNotified) return;
    transformSettlementNotified = true;
    for (const transform of transforms) {
      try {
        transform.onRequestSettled?.(reqId);
      } catch (err) {
        logger.warn?.('request transform settlement hook threw', {
          reqId,
          err: redactSensitiveLogs ? 'request_transform_settlement_error' : String(err),
        });
      }
    }
  };
  return {
    markResponseSettled() {
      responseSettled = true;
      notify();
    },
    setTransformsCompleted(completed: boolean) {
      transformsCompleted = completed;
      if (completed) notify();
    },
    markRedactSensitiveLogs() {
      redactSensitiveLogs = true;
    },
    shouldRedactSensitiveLogs() {
      return redactSensitiveLogs;
    },
    notify,
  };
}

export async function createAnthropicCompatProxy(opts: ProxyOptions): Promise<ProxyHandle> {
  const resolveTarget = ((): (() => UpstreamTarget) => {
    const raw = opts.upstream;
    const readRaw = typeof raw === 'function' ? raw : () => raw;
    let cachedRaw: string | null = null;
    let cachedTarget: UpstreamTarget | null = null;
    return () => {
      const current = readRaw()?.trim() ?? '';
      if (!current) throw new Error('default upstream is not configured');
      if (cachedTarget === null || current !== cachedRaw) {
        cachedTarget = parseUpstream(current);
        cachedRaw = current;
      }
      return cachedTarget;
    };
  })();
  const transforms = opts.transformRequest ?? [stripToolUseProviderSpecificFields, stripNonAnthropicFields];
  const logger = opts.logger ?? {};
  const host = opts.host ?? '127.0.0.1';
  const maxBodyBytes = opts.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const oversizedRequestCompactor: OversizedRequestCompactor | undefined = opts.oversizedRequestCompactor;
  const requestSizeController = opts.requestSizeController;
  const MAX_LEARNED_REQUEST_SIZE_ROUTES = 512;
  const routeKeySecret = randomBytes(32);
  const learnedRequestSizeRoutes = new Map<string, RequestSizeBudget>();
  const getLearnedRequestSizeRoute = (key: string): RequestSizeBudget | undefined => {
    const existing = learnedRequestSizeRoutes.get(key);
    if (!existing) return undefined;
    learnedRequestSizeRoutes.delete(key);
    learnedRequestSizeRoutes.set(key, existing);
    return existing;
  };
  const setLearnedRequestSizeRoute = (key: string, budget: RequestSizeBudget): void => {
    learnedRequestSizeRoutes.delete(key);
    learnedRequestSizeRoutes.set(key, budget);
    while (learnedRequestSizeRoutes.size > MAX_LEARNED_REQUEST_SIZE_ROUTES) {
      const oldest = learnedRequestSizeRoutes.keys().next().value;
      if (oldest === undefined) break;
      learnedRequestSizeRoutes.delete(oldest);
    }
  };
  const requestSizeRouteKey = (ctx: RequestTransformCtx, body: unknown, format: string, route: ImageRouteInfo): string => {
    const model = route.modelId ?? (isRecord(body) && typeof body.model === 'string' ? body.model : '');
    const rawAccount = ctx.headers.authorization ?? ctx.headers['x-api-key'] ?? '';
    const routePayload = JSON.stringify([route.providerId ?? '', route.endpoint ?? ctx.url, model, 'http', format]);
    return rawAccount
      ? `1:${createHmac('sha256', rawAccount).update(routeKeySecret).update('\0').update(routePayload).digest('hex')}`
      : `0:${createHmac('sha256', routeKeySecret).update(routePayload).digest('hex')}`;
  };
  const configuredOversizedIngressBytes = opts.oversizedRequestIngressBytes;
  const oversizedIngressOverride =
    typeof configuredOversizedIngressBytes === 'number'
      && Number.isFinite(configuredOversizedIngressBytes)
      && configuredOversizedIngressBytes > 0
      ? configuredOversizedIngressBytes
      : undefined;
  const oversizedIngressBytes = oversizedRequestCompactor
    ? maxBodyBytes >= MAX_REQUEST_INGRESS_BYTES
      ? maxBodyBytes
      : Math.max(
        maxBodyBytes,
        Math.min(
          MAX_REQUEST_INGRESS_BYTES,
          oversizedIngressOverride ?? maxBodyBytes * 2,
        ),
      )
    : maxBodyBytes;
  const dumpRequestBody = opts.debugDumpRequestBody === true;

  const resolveForwardRoute = (
    decision: RoutingDecision | null,
    res: ServerResponse,
    reqId: number,
    redactErrors = false,
  ): {
    target: UpstreamTarget;
    overrideTarget?: UpstreamTarget;
    headerOverride?: Record<string, string>;
    headerDelete?: readonly string[];
    pathOverride?: string;
  } | null => {
    const pathOverride = decision?.pathOverride;
    if (pathOverride !== undefined && !isSafePathOverride(pathOverride)) {
      respondRoutingFailure(
        res,
        logger,
        reqId,
        502,
        'selected request path invalid',
        new Error('routingTransform returned an unsafe pathOverride'),
        redactErrors,
      );
      return null;
    }
    let overrideTarget: UpstreamTarget | undefined;
    try {
      overrideTarget = decision?.upstreamOverride
        ? parseUpstream(decision.upstreamOverride)
        : undefined;
    } catch (err) {
      respondRoutingFailure(res, logger, reqId, 502, 'selected upstream invalid', err, redactErrors);
      return null;
    }
    let target = overrideTarget;
    try {
      target ??= resolveTarget();
    } catch (err) {
      respondRoutingFailure(res, logger, reqId, 503, 'default upstream unavailable', err, redactErrors);
      return null;
    }
    return {
      target,
      overrideTarget,
      headerOverride: decision?.headerOverride,
      headerDelete: decision?.headerDelete,
      pathOverride,
    };
  };

  const rejectDispatchGeneration = (message: string): RoutingDecision => ({
    localHandler: async ({ res }) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'retry-after': '1',
      });
      await new Promise<void>((resolve) => {
        res.end(JSON.stringify({ error: { type: 'proxy_error', message } }), resolve);
      });
    },
  });
  const applyDispatchGate = (
    decision: RoutingDecision | null,
    reqId: number,
    ctx: RequestTransformCtx,
    propagateErrors = false,
    redactErrors = false,
  ): RoutingDecision | null => {
    if (decision?.dispatchGenerationValid) {
      try {
        if (!decision.dispatchGenerationValid()) {
          return rejectDispatchGeneration('dispatch generation changed');
        }
      } catch {
        if (propagateErrors) throw new Error('dispatch generation validation failed');
        return rejectDispatchGeneration('dispatch generation validation failed');
      }
    }
    const hook = opts.revalidateBeforeDispatch;
    if (!hook) return decision;
    try {
      return hook(decision, ctx) ?? decision;
    } catch (err) {
      if (propagateErrors) throw err;
      logger.warn?.(
        'revalidateBeforeDispatch threw; refusing dispatch',
        redactErrors
          ? { reqId, errorCode: 'dispatch_revalidation_error' }
          : { reqId, err: err instanceof Error ? err.message : String(err) },
      );
      return {
        localHandler: async ({ res }) => {
          if (res.headersSent) return;
          res.writeHead(503, {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            'retry-after': '1',
          });
          res.end(JSON.stringify({
            error: { type: 'proxy_error', message: 'dispatch revalidation failed' },
          }));
        },
      };
    }
  };

  const outboundAgentPool = new OutboundProxyAgentPool();
  const h2KeepaliveClient = opts.h2Keepalive ? new H2KeepaliveClient(opts.h2Keepalive, logger) : null;

  const resolveOutboundForTarget = async (
    target: UpstreamTarget,
    reqId: number,
    wsAttempt?: { proxyInstanceId: string; reqId: number; attempt: number },
    redactErrors = false,
  ): Promise<ResolvedOutboundProxy | undefined> => {
    const resolver = opts.resolveOutboundProxy;
    if (!resolver) return undefined;
    if (isLoopbackHostname(target.hostname)) return undefined;
    const upstreamOrigin = `${target.protocol}//${formatAuthority(target.hostname, target.port)}`;
    let raw: string | null | undefined;
    try {
      raw = await resolver(upstreamOrigin);
    } catch (err) {
      logger.warn?.(
        'outbound proxy resolver threw — using direct connection',
        wsAttempt ?? (redactErrors ? { reqId, errorCode: 'outbound_proxy_resolver_error' } : { reqId, err: String(err) }),
      );
      return undefined;
    }
    if (!raw) return undefined;
    const parsed = parseOutboundProxyUrl(raw);
    if (!parsed) {
      logger.warn?.('unsupported outbound proxy url — using direct connection', wsAttempt ?? {
        reqId,
        proxy: redactProxyUrlForLog(String(raw)),
      });
      return undefined;
    }
    logger.debug?.('using outbound proxy for upstream', wsAttempt ?? {
      reqId,
      proxy: parsed.url,
      upstream: upstreamOrigin,
    });
    const agentKey = outboundProxyAgentKey(parsed, target.protocol);
    if (parsed.kind === 'socks5') {
      return {
        target: parsed,
        agent: outboundAgentPool.get(agentKey, () => (target.protocol === 'https:'
          ? new Socks5HttpsAgent(parsed)
          : new Socks5HttpAgent(parsed))),
      };
    }
    return {
      target: parsed,
      agent: target.protocol === 'https:'
        ? outboundAgentPool.get(agentKey, () => new TunnelingHttpsAgent(parsed))
        : undefined,
    };
  };

  const isDecisionStrictH2Keepalive = (
    decision: RoutingDecision | null,
    method: string,
    routedUrl: string,
    declaredStream: boolean,
  ): boolean => {
    if (!h2KeepaliveClient || decision?.upstreamH2Keepalive !== true || method !== 'POST' || !declaredStream) {
      return false;
    }
    const pathOverride = decision.pathOverride;
    if (pathOverride !== undefined && !isSafePathOverride(pathOverride)) return false;
    let target: UpstreamTarget;
    try {
      target = decision.upstreamOverride ? parseUpstream(decision.upstreamOverride) : resolveTarget();
    } catch {
      return false;
    }
    const { upstreamPathname } = synthesizeUpstreamPathname(target, pathOverride ?? routedUrl);
    return isStrictH2KeepaliveMatch({
      enabled: true,
      decisionH2Flag: true,
      method,
      requestDeclaredStream: declaredStream,
      target,
      upstreamPathname,
      allowLoopbackTargetForTest: opts.h2Keepalive?.allowLoopbackTargetForTest === true,
    });
  };

  let inflight = 0;
  const inflightSockets = new Set<Socket>();
  const activeReplayStores = new Set<ReplaySourceStore>();
  const replaySpoolRoot = replaySpoolRoots.get(opts);

  const proxyInstanceId = randomUUID();
  let reqIdSeq = 0;

  type ResolvedRoute = NonNullable<ReturnType<typeof resolveForwardRoute>>;
  type OversizedRecoveryFn = ReturnType<NonNullable<ProxyOptions['oversizedRequestRecovery']>>;

  interface PreparedForward {
    kind: 'simple' | 'body';
    route: ResolvedRoute;
    method: string;
    url: string;
    headers: Record<string, string>;
    outBody: Buffer;
    clientModel: string;
    outbound: ResolvedOutboundProxy | undefined;
    responseToolUseIds: Set<string> | null;
    requestDeclaredStream: boolean;
    decision: RoutingDecision | null;
    requestGuard: RequestGuardInstance;
    requestCtx: RequestTransformCtx;
    transformCtx: RequestTransformCtx;
    contentType: string;
    sizeIdentity: { key: string; route: ImageRouteInfo; format: WireFormat } | undefined;
    sizeControlEnabled: boolean;
    recoverOversized: OversizedRecoveryFn;
    redactSensitiveLogs: boolean;
    decodedAtIngress?: boolean;
  }

  const prepareInboundRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    reqId: number,
    replayStore: ReplaySourceStore,
    settlement: TransformSettlement,
  ): Promise<PreparedForward | null> => {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const headers = flattenRequestHeaders(req.headers);
    const inboundRejection = admitInbound(opts.authorizeInbound, {
      method, url, headers,
      authority: req.headers.host,
      authorizationCount: req.headersDistinct.authorization?.length ?? 0,
      apiKeyCount: req.headersDistinct['x-api-key']?.length ?? 0,
      connection: req.headers.connection,
    });
    if (inboundRejection) {
      logger.warn?.('inbound request rejected', { reqId, method, path: url.split('?')[0], code: inboundRejection.code });
      req.resume();
      res.writeHead(inboundRejection.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ type: 'error', error: {
        type: inboundRejection.status === 401 ? 'authentication_error' : 'permission_error',
        code: inboundRejection.code, message: inboundRejection.message } }));
      return null;
    }
    const requestCtx: RequestTransformCtx = { reqId, method, url, headers };
    const logRequestSizeSkip = (reason: string, body: Buffer, error?: unknown, imageStats?: InlineImageSourceStats) => {
      logger.info?.('request size control skipped', {
        reqId, reason, originalBytes: body.length, ...(imageStats ?? summarizeInlineRequestImages(body)),
        ...(error === undefined ? {} : { errorType: error instanceof TypeError ? 'TypeError'
          : error instanceof SyntaxError ? 'SyntaxError' : error instanceof RangeError ? 'RangeError'
          : error instanceof Error ? 'Error' : typeof error }),
      });
    };
    const threadId = selectedHeaderValue(headers, STABLE_THREAD_ID_HEADERS) ?? '';
    const contentType = headers['content-type'] ?? '';
    let recoverOversized: OversizedRecoveryFn = null;
    if (contentType.toLowerCase().startsWith('application/json') && !req.headers['content-encoding']) {
      try { recoverOversized = opts.oversizedRequestRecovery?.(requestCtx) ?? null; }
      catch { }
    }
    const sizeControlEnabled = Boolean(requestSizeController) && requestSizeController?.enabled?.() !== false;
    let sizeIdentity: { key: string; route: ImageRouteInfo; format: WireFormat } | undefined;
    const controlRequestBody = async (
      body: Buffer,
      parsed: unknown,
      format: WireFormat,
      signal: AbortSignal,
      options?: { parsedBody?: unknown; spoolSource?: { filePath: string; bytes: number } },
    ) => {
      if (!requestSizeController) return null;
      const route = requestSizeController.route?.(requestCtx, parsed) ?? {};
      sizeIdentity = { key: requestSizeRouteKey(requestCtx, parsed, format, route), route, format };
      if (sizeControlEnabled) {
        if (options?.spoolSource) {
        } else {
          replayStore.setMemory(body);
        }
      }
      const learned = sizeControlEnabled ? getLearnedRequestSizeRoute(sizeIdentity.key) : undefined;
      return withParsedBodyHint(body, options?.parsedBody, () => requestSizeController.control(body, format, {
        route, signal, context: requestCtx, allowRemoval: sizeControlEnabled,
        ...learned, ...(learned ? { reason: 'learned' } : {}),
      }));
    };
    let sizeControlledAtIngress = false;
    let decodedAtIngress = false;
    let ingressParsedBody: unknown;
    const recoverZstdRequest = async (body: import('./oversized-attachments.js').OversizedBody): Promise<Buffer | null> => {
      const skip = (reason: string, errorType?: string) => {
        logger.info?.('request size control skipped', {
          reqId, reason, originalBytes: body.bytes, imageCount: 0, ...(errorType ? { errorType } : {}),
        });
        return null;
      };
      const releaseSlot = tryAcquireDecodingSlot();
      if (!releaseSlot) return skip('encoded-busy');
      let retained = false;
      try {
        const decoded = await decodeZstdJsonRequest({
          headers, filePath: body.filePath, bytes: body.bytes, maxBodyBytes, signal: body.signal,
        });
        if (typeof decoded === 'string') return skip(decoded);
        const format = requestSizeController!.format?.(requestCtx, decoded.parsed);
        if (!format) return skip('format-unknown');
        const controlled = await controlRequestBody(decoded.body, decoded.parsed, format, body.signal, {
          parsedBody: decoded.parsed,
        });
        if (!controlled || controlled.body.length > maxBodyBytes) return controlled?.body ?? null;
        await replayStore.spillOrDiscard(controlled.body);
        retained = true;
        delete headers['content-encoding'];
        decodedAtIngress = true;
        sizeControlledAtIngress = true;
        ingressParsedBody = controlled.parsedBody;
        logger.info?.('request size control applied to decoded body', {
          reqId, encodedBytes: body.bytes, originalBytes: controlled.originalBytes, bytes: controlled.bytes,
          removedImages: controlled.removedImages, reason: controlled.reason,
        });
        return controlled.body;
      } catch (error) {
        return skip('error', error instanceof SyntaxError ? 'SyntaxError' : error instanceof RangeError ? 'RangeError' : 'Error');
      } finally {
        if (!retained) void replayStore.release();
        releaseSlot();
      }
    };
    const ingressRecovery = sizeControlEnabled && requestSizeController
      ? async (body: import('./oversized-attachments.js').OversizedBody): Promise<Buffer | null> => {
        let raw: Buffer | undefined;
        try {
          if (isZstdEncoded(headers)) return await recoverZstdRequest(body);
          raw = await readFile(body.filePath);
          const parsedHint = requestModelHint(raw);
          const format = requestSizeController.format?.(requestCtx, parsedHint);
          if (!format) { logRequestSizeSkip('format-unknown', raw); return null; }
          const controlled = await controlRequestBody(raw, parsedHint, format, body.signal, {
            spoolSource: { filePath: body.filePath, bytes: body.bytes },
          });
          if (!controlled) return null;
          await replayStore.adoptSpoolFile(body.filePath, body.bytes, raw);
          sizeControlledAtIngress = true;
          ingressParsedBody = controlled.parsedBody;
          logger.info?.('request size control applied from disk spool', {
            reqId, originalBytes: controlled.originalBytes, bytes: controlled.bytes,
            removedImages: controlled.removedImages, reason: controlled.reason,
          });
          return controlled.body;
        } catch (error) {
          if (raw) logRequestSizeSkip('error', raw, error);
          else logger.info?.('request size control skipped', { reqId, reason: 'error', originalBytes: body.bytes, imageCount: 0, errorType: 'Error' });
          return null;
        }
      }
      : recoverOversized
      ? (body: import('./oversized-attachments.js').OversizedBody) => recoverOversized!(body, maxBodyBytes)
      : null;
    let requestGuard: RequestGuardInstance;
    try {
      requestGuard = opts.requestGuard?.(requestCtx) ?? null;
      if (requestGuard) {
        headers['accept-encoding'] = 'identity';
        attachResponseGuard(res, requestGuard, logger, reqId, () => settlement.shouldRedactSensitiveLogs());
      }
    } catch {
      res.writeHead(403); res.end(); req.resume(); return null;
    }

    const requestIngressBytes =
      sizeControlEnabled && contentType.toLowerCase().startsWith('application/json')
        ? maxBodyBytes
        : oversizedRequestCompactor && contentType.toLowerCase().startsWith('application/json')
        ? oversizedIngressBytes
        : maxBodyBytes;

    let decision: RoutingDecision | null = applyDispatchGate(null, reqId, requestCtx);
    if (decision?.localHandler) {
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        await drainRequest(req);
      }
      await runLocalHandler(
        decision.localHandler,
        { rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: requestCtx, res },
        logger,
        reqId,
        opts.localResponseObserver,
      );
      return null;
    }

    if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
      if (opts.routingTransform) {
        try {
          const maybeDecision = opts.routingTransform(undefined, requestCtx);
          decision = isPromiseLike<RoutingDecision | null>(maybeDecision)
            ? await maybeDecision
            : maybeDecision;
        } catch (err) {
          logger.warn?.('routingTransform threw, using default upstream', { reqId, err: String(err) });
        }
      }
      decision = applyDispatchGate(decision, reqId, requestCtx);
      if (decision?.localHandler) {
        logger.debug?.('▶ inbound request from client', { reqId, method, upstreamBase: 'local-handler', url, bytes: 0 });
        await runLocalHandler(
          decision.localHandler,
          { rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: requestCtx, res },
          logger,
          reqId,
          opts.localResponseObserver,
        );
        return null;
      }
      const route = resolveForwardRoute(decision, res, reqId);
      if (!route) return null;
      if (logger.isDebugEnabled?.()) {
        logger.debug?.('▶ inbound request from client', {
          reqId,
          method,
          upstreamBase: formatUpstreamBase(route.target),
          url,
          bytes: 0,
        });
      }
      const outbound = await resolveOutboundForTarget(route.target, reqId);
      decision = applyDispatchGate(decision, reqId, requestCtx);
      if (decision?.localHandler) {
        await runLocalHandler(
          decision.localHandler,
          { rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: requestCtx, res },
          logger,
          reqId,
          opts.localResponseObserver,
        );
        return null;
      }
      return {
        kind: 'simple',
        route,
        method,
        url,
        headers,
        outBody: Buffer.alloc(0),
        clientModel: '',
        outbound,
        responseToolUseIds: null,
        requestDeclaredStream: false,
        decision,
        requestGuard,
        requestCtx,
        transformCtx: requestCtx,
        contentType,
        sizeIdentity: undefined,
        sizeControlEnabled: false,
        recoverOversized: null,
        redactSensitiveLogs: false,
      };
    }

    const redactIngressQueryForH2 = ((): boolean => {
      if (!h2KeepaliveClient || method !== 'POST') return false;
      if (opts.h2Keepalive?.isIngressSensitiveCandidate) {
        try {
          return opts.h2Keepalive.isIngressSensitiveCandidate(requestCtx) === true;
        } catch {
          return false;
        }
      }
      const ingressPathname = stripUrlQuery(url);
      if (headers['x-cindy-pi-session-id'] && isStrictCopilotBusinessChatCompletionsPath(ingressPathname)) {
        return true;
      }
      try {
        const defaultTarget = resolveTarget();
        return isStrictH2KeepaliveMatch({
          enabled: true,
          decisionH2Flag: true,
          method,
          requestDeclaredStream: true,
          target: defaultTarget,
          upstreamPathname: synthesizeUpstreamPathname(defaultTarget, url).upstreamPathname,
          allowLoopbackTargetForTest: opts.h2Keepalive?.allowLoopbackTargetForTest === true,
        });
      } catch {
        return false;
      }
    })();

    const declaredBytes = Number(req.headers['content-length'] ?? '');
    const encodedInputLimit = ingressRecovery && isZstdEncoded(headers) ? encodedRequestLimit(maxBodyBytes) : undefined;
    const declaredLimit = ingressRecovery ? encodedInputLimit : requestIngressBytes;
    if (declaredLimit !== undefined && Number.isFinite(declaredBytes) && declaredBytes > declaredLimit) {
      if (redactIngressQueryForH2) settlement.markRedactSensitiveLogs();
      respondRequestTooLarge({
        req, res, logger, reqId, method,
        url: redactIngressQueryForH2 ? stripUrlQuery(url) : url,
        headers,
        limitBytes: maxBodyBytes,
        anthropicRequestErrors: opts.anthropicRequestErrors,
        declaredBytes,
        receivedBytes: 0,
      });
      return null;
    }

    let rawBody: Buffer;
    const recoveryAbort = new AbortController();
    const abortRecovery = () => recoveryAbort.abort();
    res.once('close', abortRecovery);
    try {
      rawBody = ingressRecovery
        ? await collectRecoverableBody(req, maxBodyBytes, async body => {
            try {
              const recovered = await ingressRecovery!(body);
              if (recovered) logger.info?.('oversized attachments preserved outside request', {
                reqId, originalBytes: body.bytes, recoveredBytes: recovered.length,
              });
              return recovered;
            } catch (error) {
              if (error instanceof Error && error.message === 'RECOVERY_STORAGE_EXHAUSTED') throw error;
              logger.warn?.('oversized attachment recovery failed', { reqId });
              return null;
            }
          }, recoveryAbort.signal, encodedInputLimit)
        : await collectRequestBody(req, requestIngressBytes);
    } catch (err) {
      if (redactIngressQueryForH2) settlement.markRedactSensitiveLogs();
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'REQUEST_TOO_LARGE' || msg === 'RECOVERY_STORAGE_EXHAUSTED') {
        const recoveryReason = (err as { recoveryReason?: string }).recoveryReason;
        respondRequestTooLarge({
          req, res, logger, reqId, method,
          url: redactIngressQueryForH2 ? stripUrlQuery(url) : url,
          headers,
          limitBytes: maxBodyBytes,
          anthropicRequestErrors: opts.anthropicRequestErrors,
          reason: msg === 'RECOVERY_STORAGE_EXHAUSTED' ? 'attachment_recovery_storage_exhausted'
            : recoveryReason === 'attachment_recovery_unavailable' || recoveryReason === 'recovered_body_too_large'
              ? recoveryReason : 'request_body_too_large',
          declaredBytes: null,
          receivedBytes: (err as { receivedBytes?: number }).receivedBytes ?? 0,
        });
        return null;
      }
      logger.warn?.('failed to read request body', {
        reqId,
        err: redactIngressQueryForH2 ? 'request_body_read_failed' : msg,
      });
      if (opts.anthropicRequestErrors) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'The request body could not be read.' } }));
      } else {
        res.writeHead(400);
        res.end();
      }
      return null;
    } finally {
      res.off('close', abortRecovery);
    }

    if (requestGuard) {
      try {
        rawBody = requestGuard.transformBody(rawBody);
        ingressParsedBody = undefined;
        headers['content-length'] = String(rawBody.length);
      }
      catch { res.destroy(); return null; }
    }

    let rawParsed: unknown = ingressParsedBody;
    let parsedBodyBytes: Buffer | undefined = ingressParsedBody === undefined ? undefined : rawBody;
    let cachedParsedBody: unknown = ingressParsedBody;
    const readParsedBody = (): unknown => {
      if (parsedBodyBytes === rawBody) return cachedParsedBody;
      parsedBodyBytes = rawBody;
      cachedParsedBody = undefined;
      cachedParsedBody = JSON.parse(rawBody.toString('utf8'));
      return cachedParsedBody;
    };
    const jsonRequest = contentType.toLowerCase().startsWith('application/json');
    const routeOpaqueRequest = !jsonRequest && opts.routeOpaqueRequestBody?.(requestCtx) === true;
    if (opts.routingTransform && (jsonRequest || routeOpaqueRequest)) {
      try {
        if (jsonRequest) rawParsed = readParsedBody();
      } catch {
      }
      try {
        const maybeDecision = opts.routingTransform(rawParsed, requestCtx);
        decision = isPromiseLike<RoutingDecision | null>(maybeDecision)
          ? await maybeDecision
          : maybeDecision;
      } catch (err) {
        logger.warn?.('routingTransform threw, using default upstream', {
          reqId,
          err: redactIngressQueryForH2 ? 'routing_transform_error' : String(err),
        });
      }
    }
    let preGateDeclaredStream = false;
    if (h2KeepaliveClient && decision?.upstreamH2Keepalive === true && method === 'POST') {
      let earlyParsed: unknown = rawParsed;
      if (earlyParsed === undefined && jsonRequest) {
        try { earlyParsed = rawParsed = readParsedBody(); }
        catch { earlyParsed = undefined; }
      }
      preGateDeclaredStream = isRecord(earlyParsed) && earlyParsed.stream === true;
    }
    const preGateRedactForH2 = Boolean(
      h2KeepaliveClient && (
        decision?.suppressSensitiveLogs === true
        || isDecisionStrictH2Keepalive(decision, method, url, preGateDeclaredStream)
      ),
    );
    if (preGateRedactForH2) settlement.markRedactSensitiveLogs();
    decision = applyDispatchGate(decision, reqId, requestCtx, false, preGateRedactForH2);

    if (requestSizeController && jsonRequest && !sizeControlledAtIngress) {
      let sizeParsed = rawParsed;
      if (sizeParsed === undefined) {
        try { sizeParsed = rawParsed = readParsedBody(); }
        catch { sizeParsed = undefined; }
      }
      const format = sizeParsed === undefined ? null : requestSizeController.format?.(requestCtx, sizeParsed);
      if (format) {
        const sizeStartedAt = Date.now();
        const preControlImageStats = summarizeInlineRequestImages(rawBody, format);
        try {
          const controlled = await controlRequestBody(rawBody, sizeParsed, format, recoveryAbort.signal, {
            parsedBody: sizeParsed,
          });
          if (controlled) {
            rawBody = controlled.body;
            rawParsed = controlled.parsedBody ?? readParsedBody();
            parsedBodyBytes = rawBody;
            cachedParsedBody = rawParsed;
            logger.info?.('request size control applied', {
              reqId,
              originalBytes: controlled.originalBytes,
              bytes: controlled.bytes,
              removedImages: controlled.removedImages,
              reason: controlled.reason,
              elapsedMs: Date.now() - sizeStartedAt,
              ...preControlImageStats,
            });
          } else if (preControlImageStats.imageCount > 0) {
            logger.info?.('request size control skipped', {
              reqId, reason: 'unchanged', originalBytes: rawBody.length, ...preControlImageStats,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message === 'REQUEST_TEXT_TOO_LARGE') {
            logger.warn?.('request text exceeds local size budget', { reqId, bytes: rawBody.length });
            res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
            res.end(JSON.stringify({ error: { type: 'request_too_large', message: 'Request text exceeds the local 32 MiB request budget after image recovery.' } }));
            return null;
          }
          logRequestSizeSkip('error', rawBody, error, preControlImageStats);
        }
      } else logRequestSizeSkip('format-unknown', rawBody);
    }

    if (decision?.localHandler) {
      void replayStore.release();
      let localRawBody = rawBody;
      let localParsedBody = rawParsed;
      if (rawBody.length > maxBodyBytes && oversizedRequestCompactor) {
        const originalLocalBodyBytes = rawBody.length;
        const compactStartedAt = Date.now();
        let oversizedParsed: unknown = rawParsed;
        if (oversizedParsed === undefined && jsonRequest) {
          try {
            oversizedParsed = readParsedBody();
          } catch {
            oversizedParsed = undefined;
          }
        }
        if (oversizedParsed !== undefined) {
          try {
            const compacted = oversizedRequestCompactor(oversizedParsed, requestCtx, maxBodyBytes);
            const compactedBody = isPromiseLike<unknown | null>(compacted)
              ? await compacted
              : compacted;
            if (compactedBody !== null && compactedBody !== undefined) {
              const serialized = JSON.stringify(compactedBody);
              if (typeof serialized !== 'string') throw new Error('compactor returned a non-serializable body');
              localRawBody = Buffer.from(serialized, 'utf8');
              rawBody = localRawBody;
              localParsedBody = compactedBody;
              logger.info?.('oversized request body compacted before local dispatch', {
                reqId,
                originalBytes: originalLocalBodyBytes,
                compactedBytes: localRawBody.length,
                compactionMs: Date.now() - compactStartedAt,
              });
            }
          } catch (err) {
            logger.warn?.('oversized request compactor failed; enforcing hard limit', {
              reqId,
              originalBytes: originalLocalBodyBytes,
              compactionMs: Date.now() - compactStartedAt,
              err: preGateRedactForH2 ? 'compactor_failed' : String(err),
            });
          }
        }
      }
      if (localRawBody.length > maxBodyBytes) {
        respondRequestTooLarge({
          req, res, logger, reqId, method,
          url: preGateRedactForH2 ? stripUrlQuery(url) : url,
          headers,
          limitBytes: maxBodyBytes,
          declaredBytes: Number.isFinite(declaredBytes) ? declaredBytes : null,
          receivedBytes: localRawBody.length,
        });
        return null;
      }
      if (logger.isDebugEnabled?.()) {
        logger.debug?.('▶ inbound request from client', {
          reqId,
          method,
          upstreamBase: 'local-handler',
          url: preGateRedactForH2 ? stripUrlQuery(url) : url,
          bytes: localRawBody.length,
          ...(dumpRequestBody && !preGateRedactForH2 ? { body: dumpBody(localRawBody, DEBUG_REQUEST_DUMP_MAX_BYTES) } : {}),
        });
      }
      await runLocalHandler(
        decision.localHandler,
        { rawBody: localRawBody, parsedBody: localParsedBody, ctx: requestCtx, res },
        logger,
        reqId,
        opts.localResponseObserver,
        preGateRedactForH2,
      );
      return null;
    }
    const route = resolveForwardRoute(decision, res, reqId, preGateRedactForH2);
    if (!route) return null;

    const debugOn = logger.isDebugEnabled?.() ?? false;
    const allowLoopbackH2ForTest = opts.h2Keepalive?.allowLoopbackTargetForTest === true;
    const preTransformPathname = synthesizeUpstreamPathname(route.target, route.pathOverride ?? url).upstreamPathname;
    const suppressBodyLogsForH2 = preGateRedactForH2 || isStrictH2KeepaliveMatch({
      enabled: Boolean(h2KeepaliveClient),
      decisionH2Flag: decision?.upstreamH2Keepalive === true,
      method,
      requestDeclaredStream: preGateDeclaredStream,
      target: route.target,
      upstreamPathname: preTransformPathname,
      allowLoopbackTargetForTest: allowLoopbackH2ForTest,
    });
    if (suppressBodyLogsForH2) settlement.markRedactSensitiveLogs();
    if (debugOn) {
      logger.debug?.('▶ inbound request from client', {
        reqId,
        method,
        upstreamBase: suppressBodyLogsForH2
          ? formatUpstreamBaseWithoutQuery(route.target)
          : formatUpstreamBase(route.target),
        url: suppressBodyLogsForH2 ? stripUrlQuery(url) : url,
        bytes: rawBody.length,
        ...(dumpRequestBody && !suppressBodyLogsForH2
          ? { body: dumpBody(rawBody, DEBUG_REQUEST_DUMP_MAX_BYTES) }
          : {}),
      });
    }

    const transformCtx: RequestTransformCtx = {
      ...requestCtx,
      upstreamBase: formatUpstreamBase(route.target),
    };
    const originalRawBodyBytes = rawBody.length;
    let bodyForTransforms = rawBody;
    let parsedForTransforms: unknown = rawParsed;
    if (parsedForTransforms === undefined && jsonRequest) {
      try { parsedForTransforms = rawParsed = readParsedBody(); }
      catch { }
    }
    if (rawBody.length > maxBodyBytes && oversizedRequestCompactor) {
      const compactStartedAt = Date.now();
      let oversizedParsed: unknown = rawParsed;
      if (oversizedParsed === undefined && jsonRequest) {
        try {
          oversizedParsed = readParsedBody();
        } catch {
          oversizedParsed = undefined;
        }
      }
      if (oversizedParsed !== undefined) {
        parsedForTransforms = oversizedParsed;
        try {
          const compacted = oversizedRequestCompactor(oversizedParsed, transformCtx, maxBodyBytes);
          const compactedBody = isPromiseLike<unknown | null>(compacted)
            ? await compacted
            : compacted;
          if (compactedBody !== null && compactedBody !== undefined) {
            const serialized = JSON.stringify(compactedBody);
            if (typeof serialized !== 'string') throw new Error('compactor returned a non-serializable body');
            bodyForTransforms = Buffer.from(serialized, 'utf8');
            parsedForTransforms = compactedBody;
            rawBody = bodyForTransforms;
            logger.info?.('oversized request body compacted before forwarding', {
              reqId,
              originalBytes: originalRawBodyBytes,
              compactedBytes: bodyForTransforms.length,
              compactionMs: Date.now() - compactStartedAt,
            });
          }
        } catch (err) {
          logger.warn?.('oversized request compactor failed; enforcing hard limit', {
            reqId,
            originalBytes: originalRawBodyBytes,
            compactionMs: Date.now() - compactStartedAt,
            err: suppressBodyLogsForH2 ? 'compactor_failed' : String(err),
          });
        }
      }
    }
    let transformed: Buffer | null;
    try {
      const bypassTransforms =
        opts.bypassRequestTransforms?.(rawParsed ?? parsedForTransforms, transformCtx) === true;
      transformed = bypassTransforms
        ? null
        : await runTransforms(
            bodyForTransforms,
            contentType,
            transforms,
            transformCtx,
            logger,
            parsedForTransforms,
            suppressBodyLogsForH2,
          );
      if (decision?.transformRequestBody) {
        const rewritten = await decision.transformRequestBody(
          transformed ?? bodyForTransforms,
          transformCtx,
        );
        transformed = rewritten.body;
        if (rewritten.contentType) {
          route.headerOverride = { ...route.headerOverride, 'content-type': rewritten.contentType };
        }
      }
    } catch (err) {
      logger.warn?.('request transform rejected request', {
        reqId,
        err: suppressBodyLogsForH2 ? 'request_transform_error' : String(err),
      });
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          type: 'proxy_error',
          message: 'request could not be transformed safely',
        },
      }));
      return null;
    }
    let outBody = transformed ?? bodyForTransforms;
    if (requestGuard) {
      try { outBody = requestGuard.transformBody(outBody, transformCtx); }
      catch { res.destroy(); return null; }
    }
    if (outBody.length > maxBodyBytes) {
      respondRequestTooLarge({
        req, res, logger, reqId, method,
        url: suppressBodyLogsForH2 ? stripUrlQuery(url) : url,
        headers,
        limitBytes: maxBodyBytes,
        declaredBytes: Number.isFinite(declaredBytes) ? declaredBytes : null,
        receivedBytes: outBody.length,
      });
      return null;
    }

    let parsedForRewrite: unknown = rawParsed ?? parsedForTransforms;
    if (parsedForRewrite === undefined && jsonRequest) {
      try {
        parsedForRewrite = readParsedBody();
      } catch {
        parsedForRewrite = undefined;
      }
    }
    const requestDeclaredStream =
      isRecord(parsedForRewrite) && parsedForRewrite.stream === true;
    const isKimiRequest =
      decision?.compatibilityProfiles !== undefined
        ? decision.compatibilityProfiles.includes('kimi-tool-ids-v1')
        : isRecord(parsedForRewrite) && typeof parsedForRewrite.model === 'string'
        ? /(^|[/_-])(kimi|k3(?:\.\d+)?)([/_-]|$)/i.test(parsedForRewrite.model)
        : false;
    const requestedIds = collectToolUseIdsForResponseRewrite(parsedForRewrite, { isKimiRequest });

    let responseToolUseIds: Set<string> | null = null;
    if (threadId) {
      const cache = threadMintedIdCache.get(threadId);
      if (requestedIds) {
        responseToolUseIds = requestedIds;
        if (cache && cache.size > 0) {
          for (const id of cache) responseToolUseIds.add(id);
        }
        for (const id of requestedIds) addThreadMintedId(threadMintedIdCache, threadId, id);
      } else if (cache && cache.size > 0) {
        responseToolUseIds = new Set(cache);
      } else if (isKimiRequest) {
        responseToolUseIds = new Set<string>();
      }
    } else {
      responseToolUseIds = requestedIds;
    }

    const strictH2KeepaliveEligible = isStrictH2KeepaliveMatch({
      enabled: Boolean(h2KeepaliveClient),
      decisionH2Flag: decision?.upstreamH2Keepalive === true,
      method,
      requestDeclaredStream,
      target: route.target,
      upstreamPathname: preTransformPathname,
      allowLoopbackTargetForTest: allowLoopbackH2ForTest,
    });

    const redactForMatchedH2 = suppressBodyLogsForH2 || strictH2KeepaliveEligible;
    if (redactForMatchedH2) settlement.markRedactSensitiveLogs();

    if (transformed) {
      logger.debug?.('⇄ transformed request body', {
        reqId,
        method,
        url: redactForMatchedH2 ? stripUrlQuery(url) : url,
        originalBytes: originalRawBodyBytes,
        outBytes: outBody.length,
      });
    }

    const outbound = await resolveOutboundForTarget(route.target, reqId, undefined, redactForMatchedH2);
    decision = applyDispatchGate(decision, reqId, requestCtx, false, redactForMatchedH2);
    if (decision?.localHandler) {
      void replayStore.release();
      await runLocalHandler(
        decision.localHandler,
        { rawBody, parsedBody: rawParsed, ctx: requestCtx, res },
        logger,
        reqId,
        opts.localResponseObserver,
        redactForMatchedH2,
      );
      return null;
    }

    const clientModel = isRecord(parsedForRewrite) && typeof parsedForRewrite.model === 'string'
      ? parsedForRewrite.model
      : '';
    await replayStore.spillIfLarge(outBody);

    return {
      kind: 'body',
      route,
      method,
      url,
      headers,
      outBody,
      clientModel,
      outbound,
      responseToolUseIds,
      requestDeclaredStream,
      decision,
      requestGuard,
      requestCtx,
      transformCtx,
      contentType,
      sizeIdentity,
      sizeControlEnabled,
      recoverOversized,
      redactSensitiveLogs: redactForMatchedH2,
      decodedAtIngress,
    };
  };

  const dispatchPreparedForward = (
    prepared: PreparedForward,
    res: ServerResponse,
    settlement: TransformSettlement,
    replayStore: ReplaySourceStore,
  ): void => {
    const {
      kind,
      route,
      method,
      url,
      headers,
      outBody,
      clientModel,
      outbound,
      responseToolUseIds,
      requestDeclaredStream,
      decision,
      requestGuard,
      requestCtx,
      transformCtx,
      contentType,
      sizeIdentity,
      sizeControlEnabled,
      recoverOversized,
      redactSensitiveLogs,
      decodedAtIngress,
    } = prepared;
    const { reqId } = requestCtx;

    const strictH2KeepaliveMatch = Boolean(
      h2KeepaliveClient
      && isStrictH2KeepaliveMatch({
        enabled: true,
        decisionH2Flag: decision?.upstreamH2Keepalive === true,
        method,
        requestDeclaredStream,
        target: route.target,
        upstreamPathname: synthesizeUpstreamPathname(route.target, route.pathOverride ?? url).upstreamPathname,
        allowLoopbackTargetForTest: opts.h2Keepalive?.allowLoopbackTargetForTest === true,
      }),
    );
    const redactForH2Request = redactSensitiveLogs || strictH2KeepaliveMatch;
    if (redactForH2Request) settlement.markRedactSensitiveLogs();

    const beforeRetry = async (): Promise<boolean> => {
      const gated = applyDispatchGate(decision, reqId, requestCtx, true, redactForH2Request);
      if (gated?.localHandler) {
        await runLocalHandler(
          gated.localHandler,
          { rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: requestCtx, res },
          logger,
          reqId,
          opts.localResponseObserver,
          redactForH2Request,
        );
        return false;
      }
      return true;
    };

    if (kind === 'simple') {
      forward(
        route.target,
        method,
        url,
        headers,
        outBody,
        res,
        logger,
        opts.recoveryRules ?? [],
        reqId,
        true,
        route.overrideTarget,
        route.headerOverride,
        route.headerDelete,
        opts.responseObserver,
        opts.transformResponse,
        opts.rewriteErrorResponse,
        '',
        outbound,
        route.pathOverride,
        undefined,
        undefined,
        false,
        beforeRetry,
        guardForwardLifecycleObserver(decision?.forwardLifecycle),
      );
      return;
    }

    let pendingBudget: { key: string; rule: RequestSizeBudget } | undefined;
    const originalLifecycle = guardForwardLifecycleObserver(decision?.forwardLifecycle);
    const forwardLifecycle: ForwardLifecycleObserver = {
      ...originalLifecycle,
      onComplete: status => {
        if (pendingBudget && status >= 200 && status < 300 && sizeControlEnabled && requestSizeController?.enabled?.() !== false) {
          setLearnedRequestSizeRoute(
            pendingBudget.key,
            mergeRequestSizeBudgets(learnedRequestSizeRoutes.get(pendingBudget.key), pendingBudget.rule),
          );
        }
        pendingBudget = undefined;
        originalLifecycle?.onComplete?.(status);
      },
    };
    const recoverSize = async (body: Buffer, error: RequestSizeError, signal: AbortSignal): Promise<Buffer | null> => {
      if (!requestSizeController || !sizeControlEnabled || requestSizeController.enabled?.() === false) return null;
      if (error.kind === 'unsupported-image-format') {
        const restored = await requestSizeController.retry?.(body, error, requestCtx, signal);
        return restored && restored.length <= maxBodyBytes ? restored : null;
      }
      const releaseSlot = decodedAtIngress ? tryAcquireDecodingSlot() : undefined;
      if (releaseSlot === null) return null;
      try {
        return await recoverSizeFromSource(body, error, signal);
      } finally {
        releaseSlot?.();
      }
    };
    const recoverSizeFromSource = async (body: Buffer, error: RequestSizeError, signal: AbortSignal): Promise<Buffer | null> => {
      if (!requestSizeController) return null;
      const replaySource = await replayStore.read(signal);
      const source = replaySource ?? body;
      const parsed = requestModelHint(source);
      const format = sizeIdentity?.format ?? requestSizeController.format?.(requestCtx, parsed);
      if (!format) return null;
      const imageRoute = sizeIdentity?.route ?? requestSizeController.route?.(requestCtx, parsed) ?? {};
      const key = sizeIdentity?.key ?? requestSizeRouteKey(requestCtx, parsed, format, imageRoute);
      const proposed = requestSizeBudgetAfterRejection(learnedRequestSizeRoutes.get(key), error,
        { bytes: body.length, images: error.kind === 'image-count' || error.limitCount !== undefined ? countInlineRequestImages(body) : 0 },
        requestSizeModelFamily(imageRoute.modelId));
      let recovered: Buffer | null;
      settlement.setTransformsCompleted(false);
      try {
        if (opts.requestSizeRetry) recovered = await opts.requestSizeRetry(body, error, signal);
        else {
          if (!replaySource && decodedAtIngress) return null;
          const controlled = await requestSizeController.control(source, format, {
            route: imageRoute, signal, context: requestCtx, ...proposed, reason: `retry:${error.kind}`, allowRemoval: true,
          });
          if (!controlled) return null;
          signal.throwIfAborted();
          let restored = controlled.body;
          if (requestGuard) restored = requestGuard.transformBody(restored);
          const parsedRestored = restored === controlled.body ? controlled.parsedBody : undefined;
          const bypass = opts.bypassRequestTransforms?.(parsedRestored, transformCtx) === true;
          recovered = bypass ? restored : await runTransforms(restored, contentType, transforms, transformCtx, logger, parsedRestored, redactForH2Request) ?? restored;
          if (decision?.transformRequestBody) recovered = (await decision.transformRequestBody(recovered, transformCtx)).body;
          if (requestGuard) recovered = requestGuard.transformBody(recovered, transformCtx);
        }
      } finally {
        settlement.setTransformsCompleted(true);
      }
      signal.throwIfAborted();
      if (!recovered || recovered.equals(body) || recovered.length > maxBodyBytes) return null;
      pendingBudget = { key, rule: proposed };
      return recovered;
    };

    forward(
      route.target,
      method,
      url,
      headers,
      outBody,
      res,
      logger,
      opts.recoveryRules ?? [],
      reqId,
      true,
      route.overrideTarget,
      route.headerOverride,
      route.headerDelete,
      ctx => {
        void replayStore.release();
        return opts.responseObserver?.(ctx) ?? null;
      },
      opts.transformResponse,
      opts.rewriteErrorResponse,
      clientModel,
      outbound,
      route.pathOverride,
      responseToolUseIds,
      threadMintedIdCache,
      requestDeclaredStream,
      beforeRetry,
      forwardLifecycle,
      sizeControlEnabled && requestSizeController
        ? async (body, signal, readError) => {
          await new Promise<void>(resolve => setImmediate(resolve));
          signal.throwIfAborted();
          const error = readError();
          return recoverSize(body, error.kind === 'other' ? { kind: 'request-too-large' } : error, signal);
        }
        : recoverOversized ? (body, signal) => collectRecoverableBody(
          Readable.from([body]), body.length - 1,
          spooled => recoverOversized!({ ...spooled, upstreamRejected: true }, body.length - 1), signal,
        ) : undefined,
      requestSizeController && !sizeControlEnabled ? undefined : requestSizeController
        ? recoverSize : opts.requestSizeRetry,
      requestCtx,
      h2KeepaliveClient
      && isStrictH2KeepaliveMatch({
        enabled: true,
        decisionH2Flag: decision?.upstreamH2Keepalive === true,
        method,
        requestDeclaredStream,
        target: route.target,
        upstreamPathname: synthesizeUpstreamPathname(route.target, route.pathOverride ?? url).upstreamPathname,
        allowLoopbackTargetForTest: opts.h2Keepalive?.allowLoopbackTargetForTest === true,
      })
        ? {
            client: h2KeepaliveClient,
            allowLoopbackTargetForTest: opts.h2Keepalive?.allowLoopbackTargetForTest === true,
            mode: 'eligible',
            proxyRecoveryRetries: 0,
            suppressBodyLogs: true,
          }
        : undefined,
    );
  };

  const server: Server = createServer(async (req, res) => {
    inflight++;
    const reqId = ++reqIdSeq;
    const settlement = createTransformSettlement(transforms, reqId, logger);
    const replayStore = new ReplaySourceStore(
      activeReplayStores,
      replaySpoolRoot ? { spoolRoot: replaySpoolRoot } : undefined,
    );
    const onSettled = (): void => {
      settlement.markResponseSettled();
      void replayStore.release();
    };
    res.once('finish', onSettled);
    res.once('close', () => {
      inflight--;
      onSettled();
    });

    const prepared = await prepareInboundRequest(req, res, reqId, replayStore, settlement)
      .finally(() => settlement.setTransformsCompleted(true));
    if (!prepared) {
      void replayStore.release();
      return;
    }
    dispatchPreparedForward(prepared, res, settlement, replayStore);
  });

  const threadMintedIdCache = new Map<string, Set<string>>();

  let liveWebSockets = 0;
  interface LiveWebSocket {
    readonly threadId: string;
    readonly clientSocket: Socket;
    upstreamSocket: Socket | null;
    closeForHostFallback(): void;
  }
  const liveWebSocketConnections = new Set<LiveWebSocket>();
  const provenWebSocketHandshakes = new Map<string, ProvenWebSocketHandshake>();

  server.on('upgrade', (req, clientSocket: Socket, head: Buffer) => {
    const reqId = ++reqIdSeq;
    let upstreamAttempt = 0;
    const attemptFields = () => ({ proxyInstanceId, reqId, attempt: upstreamAttempt });
    const startedAt = performance.now();
    let handshakeFinished = false;
    const finishUpgrade = (
      outcome: 'success' | 'failed' | 'cancelled' | 'http-fallback', why: string, status?: number,
      level: 'info' | 'warn' | 'error' = 'info',
    ): void => {
      if (handshakeFinished) return;
      handshakeFinished = true;
      logger[level]?.('websocket upgrade result', {
        ...attemptFields(), outcome, why, status, elapsedMs: Math.round(performance.now() - startedAt),
      });
    };
    const headers = flattenRequestHeaders(req.headers);
    const url = req.url ?? '/';
    const inboundRejection = admitInbound(opts.authorizeInbound, {
      method: req.method ?? 'GET', url, headers,
      authority: req.headers.host,
      authorizationCount: req.headersDistinct.authorization?.length ?? 0,
      apiKeyCount: req.headersDistinct['x-api-key']?.length ?? 0,
      connection: req.headers.connection,
    });
    if (inboundRejection) {
      finishUpgrade('failed', 'inbound upgrade rejected', inboundRejection.status, 'warn');
      writeUpgradeFailure(clientSocket, inboundRejection.status, inboundRejection.status === 401 ? 'Unauthorized' : 'Forbidden');
      return;
    }
    const resolveWsUpstream = opts.resolveWebSocketUpstream;

    if (!resolveWsUpstream) {
      finishUpgrade('failed', 'no-upstream-resolver', 501);
      writeUpgradeFailure(clientSocket, 501, 'Not Implemented');
      return;
    }
    if ((headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      finishUpgrade('failed', 'unsupported-upgrade', 501);
      writeUpgradeFailure(clientSocket, 501, 'Not Implemented');
      return;
    }
    let upstreamUrl: string | null;
    try {
      upstreamUrl = resolveWsUpstream({ url, headers });
    } catch {
      finishUpgrade('failed', 'resolver-error', 500, 'error');
      writeUpgradeFailure(clientSocket, 500, 'Internal Server Error');
      return;
    }
    if (!upstreamUrl) {
      finishUpgrade('http-fallback', 'host-declined', 426);
      writeUpgradeFailure(clientSocket, 426, 'Upgrade Required');
      return;
    }
    if (opts.webSocketTransforms) delete headers['sec-websocket-extensions'];
    const resolvedWebSocketUpstream = upstreamUrl;

    let target: UpstreamTarget;
    try {
      target = parseUpstream(resolvedWebSocketUpstream);
    } catch {
      finishUpgrade('failed', 'invalid-upstream', 500, 'error');
      writeUpgradeFailure(clientSocket, 500, 'Internal Server Error');
      return;
    }

    liveWebSockets += 1;

    let established = false;
    let settled = false;
    let upstreamReqForEarlyClose: ClientRequest | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHandshakeTimer = (): void => {
      if (handshakeTimer === null) return;
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    };
    let removeAuthorizationListener: (() => void) | undefined;
    let authorizeWebSocket: (() => boolean) | undefined;
    let preparedTransforms: (() => { outbound: Transform; inbound: Transform }) | undefined;
    let onUpgradeFailure: ((status: number, body: string) => Promise<void>) | undefined;
    const threadId = selectedHeaderValue(headers, STABLE_THREAD_ID_HEADERS);
    const provenHandshake = opts.retryProvenWebSocketUpgrades && threadId
      ? provenWebSocketHandshakes.get(threadId)
      : undefined;
    const localHandshake = provenHandshake
      && provenWebSocketHandshakeMatchesRequest(
        provenHandshake,
        resolvedWebSocketUpstream,
        url,
        headers,
      )
      ? serializeProvenWebSocketHandshake(headers, provenHandshake)
      : null;
    const locallyAcceptedForReconnect = localHandshake !== null;
    const connection: LiveWebSocket = {
      threadId,
      clientSocket,
      upstreamSocket: null,
      closeForHostFallback: () => {
        settle('host-http-fallback', 'cancelled');
        connection.upstreamSocket?.destroy();
        clientSocket.destroy();
        if (!established) upstreamReqForEarlyClose?.destroy();
      },
    };
    const settle = (why: string, outcome: 'failed' | 'cancelled' | 'http-fallback' = 'failed', status?: number): void => {
      if (settled) return;
      settled = true;
      clearHandshakeTimer();
      removeAuthorizationListener?.();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      liveWebSockets -= 1;
      liveWebSocketConnections.delete(connection);
      if (handshakeFinished) {
        logger.info?.('◀ websocket closed', { ...attemptFields(), why, live: liveWebSockets });
      } else {
        finishUpgrade(outcome, why, status);
      }
    };
    liveWebSocketConnections.add(connection);

    clientSocket.on('end', () => {
      if (established || settled) return;
      settle('client-end-before-upgrade', 'cancelled');
      upstreamReqForEarlyClose?.destroy();
      clientSocket.end();
    });
    clientSocket.on('close', () => {
      settle('client-close', 'cancelled');
      if (!established) {
        upstreamReqForEarlyClose?.destroy();
        return;
      }
      if (!clientSocket.readableEnded) connection.upstreamSocket?.destroy();
    });
    clientSocket.on('error', () => {
      if (established) return;
      settle('client-error', 'cancelled');
      upstreamReqForEarlyClose?.destroy();
    });

    if (locallyAcceptedForReconnect) {
      clientSocket.pause();
      try {
        clientSocket.write(localHandshake);
        logger.info?.('websocket reconnect held by local proxy', attemptFields());
      } catch {
        settle('local-reconnect-handshake-error');
        clientSocket.destroy();
        return;
      }
    }

    const scheduleReconnectAttempt = (why: string): void => {
      if (!locallyAcceptedForReconnect || settled || clientSocket.destroyed) return;
      clearHandshakeTimer();
      upstreamReqForEarlyClose = null;
      const exponent = Math.max(0, Math.min(upstreamAttempt - 1, 8));
      const delayMs = Math.min(
        WEBSOCKET_RECONNECT_INITIAL_DELAY_MS * (2 ** exponent),
        WEBSOCKET_RECONNECT_MAX_DELAY_MS,
      );
      logger.warn?.('websocket reconnect upstream unavailable; retrying in proxy', {
        ...attemptFields(),
        delayMs,
        why,
      });
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startUpstreamAttempt();
      }, delayMs);
      reconnectTimer.unref?.();
    };

    function startUpstreamAttempt(): void {
      upstreamAttempt += 1;
      const attempt = attemptFields();
      void (async () => {
        const outbound = await resolveOutboundForTarget(target, reqId, attempt);
        if (settled || clientSocket.destroyed) return;
        let outboundHeaders = headers;
        if (opts.prepareWebSocketRequest) {
          const prepared = await opts.prepareWebSocketRequest({ url, headers });
          if (settled || clientSocket.destroyed) return;
          const revoke = (): void => {
            settle('host-authorization-revoked', 'cancelled');
            upstreamReqForEarlyClose?.destroy();
            connection.upstreamSocket?.destroy();
            clientSocket.destroy();
          };
          if (prepared.signal.aborted) { revoke(); return; }
          removeAuthorizationListener?.();
          prepared.signal.addEventListener('abort', revoke, { once: true });
          removeAuthorizationListener = () => prepared.signal.removeEventListener('abort', revoke);
          outboundHeaders = prepared.headers;
          authorizeWebSocket = prepared.authorize;
          onUpgradeFailure = prepared.onUpgradeFailure;
          if (prepared.transforms && !opts.webSocketTransforms) throw new Error('WEBSOCKET_TRANSFORMS_REQUIRE_UNCOMPRESSED_NEGOTIATION');
          preparedTransforms = prepared.transforms;
        }
        let attemptSettled = false;

      const inboundPath = url.replace(/^\/v1(?=\/|$)/, '') || '/';
      const upstreamPath =
        `${target.basePath}${inboundPath.startsWith('/') ? inboundPath : `/${inboundPath}`}`;
      const reqFn = target.protocol === 'https:' ? httpsRequest : httpRequest;

      logger.info?.('▶ upgrade to upstream', {
        ...attempt, viaProxy: Boolean(outbound),
      });

      const upstreamReq = reqFn({
        hostname: target.hostname,
        port: target.port,
        method: req.method ?? 'GET',
        path: upstreamPath,
        headers: {
          ...outboundHeaders,
          host: formatHostHeader(target.hostname, target.port, target.protocol),
          connection: 'Upgrade',
          upgrade: 'websocket',
        },
        ...(outbound ? { agent: outbound.agent } : {}),
      });
      upstreamReqForEarlyClose = upstreamReq;

      const failTransientAttempt = (
        why: 'handshake-timeout' | 'upstream-error',
        status: 502 | 504,
        message: 'Bad Gateway' | 'Gateway Timeout',
      ): void => {
        if (attemptSettled || established || settled) return;
        attemptSettled = true;
        clearHandshakeTimer();
        if (locallyAcceptedForReconnect) {
          scheduleReconnectAttempt(why);
          return;
        }
        settle(why, 'failed', status);
        writeUpgradeFailure(clientSocket, status, message);
      };

      handshakeTimer = setTimeout(() => {
        if (attemptSettled || established || settled) return;
        logger.warn?.('upgrade handshake timed out', attempt);
        failTransientAttempt('handshake-timeout', 504, 'Gateway Timeout');
        upstreamReq.destroy();
      }, WEBSOCKET_UPGRADE_TIMEOUT_MS);
      handshakeTimer.unref?.();

      upstreamReq.on('upgrade', (upstreamRes, upstreamSocket: Socket, upstreamHead: Buffer) => {
        if (attemptSettled) {
          upstreamSocket.destroy();
          return;
        }
        attemptSettled = true;
        clearHandshakeTimer();
        upstreamReqForEarlyClose = null;
        upstreamReq.setTimeout(0);
        upstreamSocket.setTimeout(0);

        if (settled || clientSocket.destroyed || upstreamSocket.destroyed) {
          settle('upgrade-raced-with-close', clientSocket.destroyed ? 'cancelled' : 'failed');
          upstreamSocket.destroy();
          clientSocket.destroy();
          return;
        }

        if (
          locallyAcceptedForReconnect
          && provenHandshake
          && !provenWebSocketHandshakeMatchesResponse(provenHandshake, upstreamRes)
        ) {
          provenWebSocketHandshakes.delete(threadId);
          settle('reconnect-negotiation-changed');
          upstreamSocket.destroy();
          clientSocket.destroy();
          return;
        }

        if (opts.webSocketTransforms && upstreamRes.headers['sec-websocket-extensions']) {
          settle('unexpected-websocket-extension'); upstreamSocket.destroy(); clientSocket.destroy(); return;
        }
        established = true;
        connection.upstreamSocket = upstreamSocket;
        if (opts.retryProvenWebSocketUpgrades) {
          rememberProvenWebSocketHandshake(
            provenWebSocketHandshakes,
            threadId,
            createProvenWebSocketHandshake(
              resolvedWebSocketUpstream,
              url,
              headers,
              upstreamRes,
            ),
          );
        }

        upstreamSocket.on('close', () => {
          settle('upstream-close');
          if (!upstreamSocket.readableEnded) clientSocket.destroy();
        });

        const abort = (why: string) => (): void => {
          settle(why);
          upstreamSocket.destroy();
          clientSocket.destroy();
        };
        clientSocket.on('error', abort('client-error'));
        upstreamSocket.on('error', abort('upstream-error'));

        let guarded: ReturnType<NonNullable<ProxyOptions['webSocketTransforms']>> | undefined;
        try { guarded = preparedTransforms?.() ?? opts.webSocketTransforms?.({ url, headers }); }
        catch { abort('websocket-guard-failed')(); return; }
        if (guarded) {
          guarded.outbound.on('error', abort('websocket-outbound-rejected'));
          guarded.inbound.on('error', abort('websocket-inbound-rejected'));
          clientSocket.once('close', () => { guarded?.outbound.destroy(); guarded?.inbound.destroy(); });
          guarded.outbound.pipe(upstreamSocket);
          guarded.inbound.pipe(clientSocket);
        }
        const authorizationGate = authorizeWebSocket ? new Transform({
          transform(chunk, _encoding, callback) {
            try {
              if (!authorizeWebSocket!()) { callback(new Error('WEBSOCKET_AUTHORIZATION_CHANGED')); return; }
              callback(null, chunk);
            } catch (error) {
              callback(error instanceof Error ? error : new Error('WEBSOCKET_AUTHORIZATION_CHANGED'));
            }
          },
        }) : undefined;
        if (authorizationGate) {
          authorizationGate.on('error', abort('host-authorization-changed'));
          clientSocket.once('close', () => authorizationGate.destroy());
          authorizationGate.pipe(guarded?.outbound ?? upstreamSocket);
        }
        const outboundStream = authorizationGate ?? guarded?.outbound ?? upstreamSocket;
        try {
          if (!locallyAcceptedForReconnect) {
            clientSocket.write(serializeResponseHead(upstreamRes));
          }
          if (upstreamHead?.length) (guarded?.inbound ?? clientSocket).write(upstreamHead);
          if (head?.length) outboundStream.write(head);

          clientSocket.setNoDelay(true);
          upstreamSocket.setNoDelay(true);
        } catch {
          abort('handshake-forward-error')();
          return;
        }

        upstreamSocket.pipe(guarded?.inbound ?? clientSocket);
        clientSocket.pipe(outboundStream);
        if (locallyAcceptedForReconnect) clientSocket.resume();
        finishUpgrade('success', 'established', upstreamRes.statusCode);
      });

      upstreamReq.on('response', (upstreamRes) => {
        if (attemptSettled) {
          upstreamRes.resume();
          return;
        }
        attemptSettled = true;
        clearHandshakeTimer();
        upstreamReqForEarlyClose = null;
        const status = upstreamRes.statusCode ?? 502;
        const fallbackToHttp = !locallyAcceptedForReconnect && shouldFallbackToHttpAfterUpgradeResponse(status);
        settle('upstream-refused', fallbackToHttp ? 'http-fallback' : 'failed', status);
        if (onUpgradeFailure && (status === 401 || status === 403)) {
          const observe = onUpgradeFailure;
          const chunks: Buffer[] = [];
          let bytes = 0;
          upstreamRes.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes <= 64 * 1024) chunks.push(Buffer.from(chunk));
          });
          upstreamRes.once('end', () => {
            if (bytes <= 64 * 1024) void observe(status, Buffer.concat(chunks).toString('utf8')).catch(() => {});
          });
        }
        logger.warn?.('upstream refused websocket upgrade', {
          ...attempt, status,
        });
        upstreamReq.setTimeout(0);
        if (locallyAcceptedForReconnect) {
          provenWebSocketHandshakes.delete(threadId);
          upstreamRes.once('error', () => {});
          upstreamRes.resume();
          clientSocket.destroy();
          return;
        }
        if (fallbackToHttp) {
          logger.info?.('websocket upgrade unsupported on current path — falling back to HTTP', {
            ...attempt, status,
          });
          upstreamRes.once('error', () => {
            logger.warn?.('websocket fallback response body failed', {
              ...attempt, status,
            });
          });
          upstreamRes.resume();
          writeUpgradeFailure(clientSocket, 426, 'Upgrade Required');
          return;
        }
        try {
          clientSocket.write(serializeResponseHead(upstreamRes, {
            dropHeaders: ['transfer-encoding', 'content-length', 'connection', 'keep-alive'],
            extraHeaders: { Connection: 'close' },
          }));
        } catch {
        }
        let refusalBodyTerminal = false;
        const failRefusalBody = (reason: 'error' | 'aborted' | 'close'): void => {
          if (refusalBodyTerminal) return;
          refusalBodyTerminal = true;
          logger.warn?.('websocket refusal response body failed', {
            ...attempt, status, reason,
          });
          if (!clientSocket.destroyed) {
            clientSocket.end(() => clientSocket.destroy());
          }
        };
        upstreamRes.once('end', () => {
          refusalBodyTerminal = true;
        });
        upstreamRes.once('error', () => failRefusalBody('error'));
        upstreamRes.once('aborted', () => failRefusalBody('aborted'));
        upstreamRes.once('close', () => {
          if (refusalBodyTerminal || upstreamRes.complete) return;
          failRefusalBody('close');
        });
        upstreamRes.pipe(clientSocket);
      });

      upstreamReq.on('error', () => {
        if (!attemptSettled && !established && !settled) logger.warn?.('upgrade upstream request failed', attempt);
        failTransientAttempt('upstream-error', 502, 'Bad Gateway');
      });

      upstreamReq.end();
      })().catch(() => {
        logger.error?.('websocket upgrade handler threw', attempt);
        if (established || settled) return;
        if (locallyAcceptedForReconnect) {
          scheduleReconnectAttempt('handler-error');
          return;
        }
        settle('handler-error', 'failed', 500);
        writeUpgradeFailure(clientSocket, 500, 'Internal Server Error');
      });
    }
    startUpstreamAttempt();
  });

  server.on('connection', (socket) => {
    inflightSockets.add(socket);
    socket.on('close', () => inflightSockets.delete(socket));
  });

  const port = await listenOnFetchSafeLoopbackPort(server, host, logger);
  const hostInUrl = host.includes(':') ? `[${host}]` : host;
  const url = `http://${hostInUrl}:${port}`;

  logger.debug?.('anthropic-compat-proxy listening', { url, upstream: opts.upstream });

  const disconnectWebSocketsForThread = (threadId: string): number => {
    const normalized = threadId.trim();
    if (!normalized) return 0;
    const matches = Array.from(liveWebSocketConnections)
      .filter((connection) => connection.threadId === normalized);
    for (const connection of matches) connection.closeForHostFallback();
    return matches.length;
  };

  return {
    url,
    disconnectWebSocketsForThread(threadId) {
      return disconnectWebSocketsForThread(threadId);
    },
    forgetWebSocketStateForThread(threadId) {
      const normalized = threadId.trim();
      if (!normalized) return 0;
      provenWebSocketHandshakes.delete(normalized);
      return disconnectWebSocketsForThread(normalized);
    },
    hasProvenWebSocketForThread(threadId) {
      const normalized = threadId.trim();
      return normalized !== '' && provenWebSocketHandshakes.has(normalized);
    },
    async dispose() {
      logger.debug?.('anthropic-compat-proxy disposing', { inflight });
      for (const connection of Array.from(liveWebSocketConnections)) {
        connection.closeForHostFallback();
      }
      for (const s of inflightSockets) {
        try { s.destroy(); } catch { }
      }
      if (h2KeepaliveClient) {
        await h2KeepaliveClient.dispose();
      }
      outboundAgentPool.destroy();
      learnedRequestSizeRoutes.clear();
      provenWebSocketHandshakes.clear();
      await Promise.all(Array.from(activeReplayStores, store => store.release()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
