import { canSendDelta, deltaRejection, hasDuplicateDeltaCredentials, isDeltaHeader, managedDeltaRoute, requestDeltas, type DeltaDispatch } from './delta-request.js';
import { classifyUpstreamHttpError, isUpstreamHttpStatus, responsesInputItemCount, type ResponseStreamDiagnostics } from '@cindy/model-compat';
import { installResponseGuard } from './response-guard.js';
import { collectRecoverableBody, reserveAttachmentTransferDisk, type RecoverableBodyDiagnostics } from './oversized-attachments.js';
import { countInlineRequestImages, mergeRequestSizeBudgets, readRequestSizeControlDiagnostics, requestSizeBudgetAfterRejection, requestSizeModelFamily, summarizeInlineRequestImages, withParsedBodyHint, type ImageRouteInfo, type InlineImageSourceStats, type RequestSizeBudget, type RequestSizeControlDiagnostics, type WireFormat } from './request-size-control.js';
import { classifyRequestSizeError, type RequestSizeError } from './request-size-errors.js';
import { sha256HexChunked } from './incremental-hash.js';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket, TcpSocketConnectOpts } from 'node:net';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { URL } from 'node:url';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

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
  decodeZstdJsonBuffer, decodeZstdJsonRequest, encodedRequestLimit, isZstdEncoded, isZstdFrame,
  REPLAY_SOURCE_SPOOL_THRESHOLD_BYTES, tryAcquireDecodingSlot,
} from './request-body-decoding.js';
import { Socks5HttpAgent, Socks5HttpsAgent } from './socks5.js';
import { describeUpstreamRequestFailure } from './upstream-failure.js';
import { stripNonAnthropicFields, stripToolUseProviderSpecificFields, stripUnparsedToolInput } from './transform.js';
import { createUnparsedToolInputStreamSanitizer } from './unparsed-tool-input-stream.js';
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

type RequestSizeRecoveryStage = 'receive' | 'decode' | 'temp_readback' | 'json_parse' | 'media_scan' | 'rewrite' | 'serialize' | 'output_too_large';

interface RequestSizeRecoveryDiagnostics {
  encodedBytes?: number;
  receivedBytes?: number;
  receivedSha256?: string | null;
  tempReadBytes?: number | null;
  tempSha256?: string | null;
  tempMatchesReceived?: boolean;
  decodedBytes?: number | null;
  decodedSha256?: string | null;
  processedBytes?: number | null;
  processedSha256?: string | null;
  rawJsonParseable?: boolean;
  stage?: RequestSizeRecoveryStage;
  firstFailureStage?: RequestSizeRecoveryStage | null;
  bytes?: number | null;
}

function errorTypeName(error: unknown): string {
  return error instanceof TypeError ? 'TypeError'
    : error instanceof SyntaxError ? 'SyntaxError' : error instanceof RangeError ? 'RangeError'
    : error instanceof Error ? 'Error' : typeof error;
}

async function digestFile(filePath: string, signal?: AbortSignal): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    signal?.throwIfAborted();
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function diagnosticsFromControl(control: RequestSizeControlDiagnostics | undefined): Partial<RequestSizeRecoveryDiagnostics> {
  if (!control) return {};
  return {
    ...(control.stage ? { stage: control.stage } : {}),
    firstFailureStage: control.firstFailureStage,
    ...(control.rawJsonParseable !== null ? { rawJsonParseable: control.rawJsonParseable } : {}),
    processedBytes: control.processedBytes,
    processedSha256: control.processedSha256,
    bytes: control.processedBytes,
  };
}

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
): void {
  logger.warn?.(message, { reqId, err: String(err) });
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
      if (value == null || isDeltaHeader(key) || dropped.has(key.toLowerCase())) return [];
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
  args: { res: ServerResponse; ctx: RequestTransformCtx; rawBody: Buffer; logger: ProxyLogger; reqId: number },
): void {
  const { res, ctx, rawBody, logger, reqId } = args;
  let sink: ResponseObserverSink | null | undefined;
  let started = false;
  let settled = false;
  const warn = (message: string, err: unknown) =>
    logger.warn?.(message, { reqId, err: err instanceof Error ? err.message : String(err) });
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
): Promise<void> {
  const { res, ctx, rawBody } = args;
  if (observe) observeLocalResponse(observe, { res, ctx, rawBody, logger, reqId });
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
    logger.error?.('local handler failed', { reqId, err: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'proxy_error', message: `local handler failed: ${String(err)}` } }));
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
  measurement?: 'exact' | 'lower-bound';
  attest?: ProxyOptions['attestLocalRequestBodyLimit'];
  anthropicRequestErrors?: boolean;
  reason?: 'request_body_too_large' | 'attachment_recovery_storage_exhausted'
    | 'attachment_recovery_unavailable' | 'recovered_body_too_large';
  diagnostics?: RequestSizeRecoveryDiagnostics;
}): void {
  const { req, res, logger } = opts;
  const storageExhausted = opts.reason === 'attachment_recovery_storage_exhausted';
  const receipt = !storageExhausted && opts.measurement && opts.receivedBytes > opts.limitBytes
    ? opts.attest?.({ method: opts.method, url: opts.url, headers: opts.headers }, {
      observedBytes: opts.receivedBytes, limitBytes: opts.limitBytes, measurement: opts.measurement,
    })
    : undefined;
  logger.warn?.(storageExhausted ? 'attachment recovery has insufficient temporary disk space → 507' : '✖ request body exceeds proxy limit → 413', {
    reqId: opts.reqId,
    method: opts.method,
    url: opts.url,
    threadId: selectedHeaderValue(opts.headers, DEFAULT_THREAD_ID_HEADERS) || undefined,
    limitBytes: opts.limitBytes,
    declaredBytes: opts.declaredBytes ?? undefined,
    ...(opts.diagnostics ?? {}),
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
    ...(receipt ? { 'x-request-id': receipt } : {}),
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
): Promise<Buffer | null> {
  if (transforms.length === 0) return null;
  if (!contentType.toLowerCase().startsWith('application/json')) return null;

  let parsed: unknown = preParsed;
  if (preParsed === undefined) {
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch (err) {
      logger.warn?.('json parse failed, falling back to passthrough', { err: String(err) });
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
      logger.warn?.('transform threw, skipping it', { err: String(err) });
    }
  }

  if (!mutated) return null;
  try {
    return Buffer.from(JSON.stringify(current), 'utf8');
  } catch (err) {
    logger.error?.('re-serialize failed, falling back to passthrough', { err: String(err) });
    return null;
  }
}

function flattenRequestHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const lk = k.toLowerCase();
    if (isDeltaHeader(lk) || lk === 'host' || lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding' || lk === 'content-length') continue;
    if (Array.isArray(v)) out[lk] = v.join(', ');
    else if (v != null) out[lk] = String(v);
  }
  return out;
}

function flattenResponseHeaders(raw: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isDeltaHeader(k)) continue;
    if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ');
    else if (v != null) out[k.toLowerCase()] = String(v);
  }
  return out;
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding']);

function mergeHeadersCaseInsensitive(
  base: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey.toLowerCase() === lower) delete merged[existingKey];
    }
    merged[key] = value;
  }
  return merged;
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

function forwardedInputItemCount(body: Buffer | undefined): number | undefined {
  if (!body || body.length > 1024 * 1024) return undefined;
  try {
    return responsesInputItemCount(JSON.parse(body.toString('utf8')));
  } catch {
    return undefined;
  }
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

interface DeltaForward {
  resolve: NonNullable<ProxyOptions['resolveDeltaContext']>;
  isEnabled(): boolean;
  route: RoutingDecision | null;
  retried: boolean;
  fence?: {
    gateway: ReturnType<typeof requestDeltas.retainGateway>;
    validate: (ctx: Parameters<NonNullable<ProxyOptions['resolveDeltaContext']>>[0]) => boolean;
  };
}

interface ForwardClient {
  clientRes: ServerResponse;
  logger: ProxyLogger;
  reqId: number;
  forwardLifecycle?: ForwardLifecycleObserver | null;
}

function failForward({ clientRes, logger, reqId, forwardLifecycle }: ForwardClient): void {
  if (clientRes.destroyed || clientRes.writableEnded) return;
  const error = new Error('The upstream request could not be dispatched.');
  try { forwardLifecycle?.onFailure?.('request-error'); }
  catch { }
  try { logger.warn?.('upstream dispatch failed', { reqId, code: 'upstream_dispatch_failed' }); }
  catch { }
  if (clientRes.headersSent) {
    clientRes.destroy(error);
    return;
  }
  clientRes.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  clientRes.end(JSON.stringify({ error: { type: 'proxy_error', code: 'upstream_dispatch_failed', message: error.message } }));
}

function forward(...args: Parameters<typeof sendForward>): void {
  void sendForward(...args).catch(() => failForward(args[0]));
}

async function sendForward(
  client: ForwardClient,
  target: UpstreamTarget,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  recoveryRules: readonly RecoveryRule[],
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
  recoverUpstreamOversized?: (body: Buffer, signal: AbortSignal, error: () => RequestSizeError) => Promise<Buffer | null>,
  recoverRequestSize?: (body: Buffer, error: ReturnType<typeof classifyRequestSizeError>, signal: AbortSignal, ctx?: RequestTransformCtx) => Promise<Buffer | null>,
  requestContext?: RequestTransformCtx,
  deltaForward?: DeltaForward,
  deltaRetryMode?: 'refresh' | 'cooldown',
): Promise<void> {
  const { clientRes, logger, reqId, forwardLifecycle } = client;
  if (!body || clientRes.destroyed || clientRes.writableEnded) return;
  const notifyForwardLifecycle = (notify: () => void): void => {
    try {
      notify();
    } catch {
    }
  };
  if (clientRes.destroyed) {
    if (forwardLifecycle?.onFailure) {
      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
    }
    logger.info?.('client already disconnected — skipping upstream forward', { reqId, method, path });
    return;
  }
  const actualTarget = overrideTarget ?? target;
  let actualHeaders = headerOverride
    ? mergeHeadersCaseInsensitive(headers, headerOverride)
    : headers;
  if (headerDelete && headerDelete.length > 0) {
    if (actualHeaders === headers) actualHeaders = { ...headers };
    const toDelete = new Set(headerDelete.map((h) => h.toLowerCase()));
    for (const key of Object.keys(actualHeaders)) {
      if (toDelete.has(key.toLowerCase())) delete actualHeaders[key];
    }
  }
  for (const key of Object.keys(actualHeaders)) {
    if (isDeltaHeader(key) || HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) {
      if (actualHeaders === headers) actualHeaders = { ...headers };
      delete actualHeaders[key];
    }
  }
  const reqFn = actualTarget.protocol === 'https:' ? httpsRequest : httpRequest;
  const routedPath = pathOverride ?? path;
  const queryIndex = routedPath.indexOf('?');
  const routedPathname = queryIndex === -1 ? routedPath : routedPath.slice(0, queryIndex);
  const routedQuery = queryIndex === -1 ? '' : routedPath.slice(queryIndex + 1);
  const sanitizeToolInputStream = requestDeclaredStream && /(?:^|\/)messages\/?$/.test(routedPathname);
  if (sanitizeToolInputStream) {
    if (actualHeaders === headers) actualHeaders = { ...headers };
    for (const key of Object.keys(actualHeaders)) {
      if (key.toLowerCase() === 'accept-encoding') delete actualHeaders[key];
    }
    actualHeaders['accept-encoding'] = 'identity';
  }
  const upstreamBasePath =
    routedPathname === '/v1' || routedPathname.startsWith('/v1/')
      ? actualTarget.basePath.replace(/\/v1$/, '')
      : actualTarget.basePath;
  const upstreamPathname =
    `${upstreamBasePath}${routedPathname.startsWith('/') ? routedPathname : '/' + routedPathname}`;
  const upstreamQuery = [actualTarget.baseQuery, routedQuery].filter(Boolean).join('&');
  const upstreamPath = upstreamQuery ? `${upstreamPathname}?${upstreamQuery}` : upstreamPathname;

  let delta: DeltaDispatch | undefined;
  const context = deltaForward && requestContext ? {
    request: requestContext,
    route: deltaForward.route,
    upstreamBase: formatUpstreamBase(actualTarget),
    headers: actualHeaders,
  } : undefined;
  const validateDeltaContext = context && deltaForward
    ? () => deltaForward.fence?.validate(context) ?? false
    : undefined;
  const rejectStaleDispatch = () => {
    notifyForwardLifecycle(() => forwardLifecycle?.onFailure?.('retry-rejected'));
    respondRoutingFailure(clientRes, logger, reqId, 503, 'dispatch revalidation failed', new Error('dispatch context changed'));
  };
  if (deltaForward?.fence && !validateDeltaContext?.()) {
    rejectStaleDispatch();
    return;
  }

  let requestMeta: ReturnType<typeof requestModelHint> | undefined;
  const readRequestMeta = () => {
    try { return requestModelHint(body!); }
    catch { return {}; }
  };
  if (responseObserver && method === 'POST' && upstreamPathname.endsWith('/responses')) {
    requestMeta = readRequestMeta();
  }
  if (context && deltaForward && deltaRetryMode !== 'cooldown' &&
    !hasDuplicateDeltaCredentials(Object.keys(headerOverride ?? {})) &&
    canSendDelta(method, upstreamPath, actualHeaders, body) && deltaForward.isEnabled()) {
    const resolve = deltaForward.resolve;
    const readDeltaContext = (ctx: typeof context) => {
      try { return ctx.route?.dispatchGenerationValid?.() === false ? null : resolve(ctx); }
      catch { return null; }
    };
    const managed = readDeltaContext(context);
    if (managed && managedDeltaRoute(context.upstreamBase, managed.endpoint, actualHeaders, managed.credential)) {
      const model = (requestMeta ??= readRequestMeta()).model;
      if (model) {
        if (!deltaForward.fence) {
          const gateway = requestDeltas.retainGateway(managed.gateway, managed.credential, managed.providerId);
          clientRes.once('close', () => requestDeltas.releaseGateway(gateway));
          deltaForward.fence = {
            gateway,
            validate: ctx => {
              const current = readDeltaContext(ctx);
              return requestDeltas.isCurrentGateway(gateway) && !!current &&
                current.gateway === managed.gateway && current.credential === managed.credential &&
                current.endpoint === managed.endpoint && current.identity === managed.identity &&
                current.providerId === managed.providerId &&
                managedDeltaRoute(ctx.upstreamBase, managed.endpoint, ctx.headers, managed.credential);
            },
          };
        }
        delta = await requestDeltas.prepare({
          identity: managed.identity, upstream: context.upstreamBase, path: upstreamPathname, query: upstreamQuery, model, body,
          forceFull: deltaForward.retried,
        }, deltaForward.fence.gateway);
        try {
          if (beforeRetry && !(await beforeRetry())) {
            notifyForwardLifecycle(() => forwardLifecycle?.onFailure?.('retry-rejected'));
            return;
          }
        } catch {
          notifyForwardLifecycle(() => forwardLifecycle?.onFailure?.('retry-error'));
          respondRoutingFailure(clientRes, logger, reqId, 503, 'dispatch revalidation failed', new Error('dispatch revalidation failed'));
          return;
        }
      }
    }
  }
  if (clientRes.destroyed || clientRes.writableEnded) return;
  if (deltaForward?.fence && !validateDeltaContext?.()) {
    rejectStaleDispatch();
    return;
  }

  if (delta && (!deltaForward?.isEnabled() || !requestDeltas.markSent(delta))) delta = undefined;
  const bodyBytes = body.length;
  let wireBody: Buffer | undefined = delta?.wireBody ?? body;
  if (delta) delta.wireBody = undefined;
  let pendingBody: Buffer | undefined = body;
  body = undefined;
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

  const upstreamOptions: RequestOptions & Pick<TcpSocketConnectOpts, 'autoSelectFamilyAttemptTimeout'> = {
    hostname: actualTarget.hostname,
    port: actualTarget.port,
    method,
    path: upstreamPath,
    headers: mergeHeadersCaseInsensitive(actualHeaders, {
      host: formatHostHeader(actualTarget.hostname, actualTarget.port, actualTarget.protocol),
      'content-length': String(wireBody.length),
      ...delta?.headers,
    }),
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
        upstreamOptions.headers = mergeHeadersCaseInsensitive(
          upstreamOptions.headers as Record<string, string>,
          { 'proxy-authorization': outboundProxy.target.authHeader },
        );
      }
    }
  }
  if (forwardLifecycle?.onStart) {
    notifyForwardLifecycle(() => forwardLifecycle.onStart?.());
  }
  let upstreamReq: ClientRequest;
  try {
    upstreamReq = reqFn(upstreamOptions);
  } catch (error) {
    if (delta) requestDeltas.invalidate(delta);
    releasePendingBody();
    throw error;
  }
  const upstreamStartedAt = Date.now();
  let receivedBytes = 0;
  let lastChunkBytes = 0;
  let lastChunkAt: number | null = null;
  const recordUpstreamChunk = (chunk: Buffer, bytes: number): void => {
    receivedBytes = bytes;
    lastChunkBytes = chunk.length;
    lastChunkAt = Date.now();
  };
  let clientAborted = false;
  let proxyDestroyedClient = false;
  let upstreamFailureHandled = false;
  let upstreamResponseTerminal: 'end' | 'error' | 'aborted' | 'close' | 'client-aborted' | null = null;
  let failActiveResponse: ((err: unknown) => void) | null = null;
  let completeAfterTerminalSseEvent: (() => boolean) | null = null;
  const pendingResponseTransforms = new Set<Transform>();
  let responseStreamDiagnostics: (() => Record<string, unknown>) | null = null;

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
    if (delta) requestDeltas.invalidate(delta);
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
      upstreamReq.destroy();
      return;
    }
    clientAborted = true;
    if (delta) requestDeltas.invalidate(delta);
    releasePendingBody();
    if (upstreamResponseTerminal === null) upstreamResponseTerminal = 'client-aborted';
    if (forwardLifecycle?.onFailure) {
      notifyForwardLifecycle(() => forwardLifecycle.onFailure?.('client-aborted'));
    }
    logger.info?.('client disconnected mid-response — aborting upstream request', {
      reqId,
      method,
      path: upstreamPathname,
      bytes: receivedBytes,
      lastChunkBytes,
      lastChunkAt,
      elapsedMs: Date.now() - upstreamStartedAt,
      ...(responseStreamDiagnostics?.() ?? {}),
    });
    upstreamReq.destroy(new Error('client aborted before response completed'));
  });

  const handleUpstreamResponse = (upstreamRes: IncomingMessage, skipRecovery = false): void => {
    if (clientAborted || upstreamFailureHandled || clientRes.destroyed || upstreamResponseTerminal === 'client-aborted') {
      upstreamRes.resume();
      return;
    }

    const status = upstreamRes.statusCode ?? 502;
    const deltaResult = upstreamRes.headers['x-delta-result'];
    const rejection = status === 409 && delta?.sentDelta ? deltaRejection(deltaResult) : undefined;
    if (!skipRecovery && delta) {
      const currentDeltaContext = deltaForward?.isEnabled() && validateDeltaContext?.();
      if (!currentDeltaContext || (delta.sentDelta && deltaResult !== 'applied')) {
        requestDeltas.invalidate(delta);
      } else if (pendingBody && (!delta.sentDelta || (status >= 200 && status < 300))) {
        requestDeltas.settle(delta, pendingBody, status, upstreamRes.headers['x-delta-version']);
      }
      if (rejection && deltaForward && !deltaForward.retried && pendingBody) {
        deltaForward.retried = true;
        if (rejection === 'cooldown' && currentDeltaContext) requestDeltas.cooldown(delta);
        const fullBody = pendingBody;
        const validate = activeBeforeRetry;
        const recoverOversized = activeRecoverOversized;
        const recoverSize = activeRecoverSize;
        upstreamResponseTerminal = 'end';
        upstreamRes.on('error', () => {});
        upstreamRes.destroy();
        releasePendingBody();
        void (async () => {
          if (validate && !(await validate())) return;
          if (clientRes.destroyed || clientRes.writableEnded) return;
          if (!validateDeltaContext?.()) {
            notifyForwardLifecycle(() => forwardLifecycle?.onFailure?.('retry-rejected'));
            respondRoutingFailure(clientRes, logger, reqId, 503, 'dispatch revalidation failed', new Error('dispatch context changed'));
            return;
          }
          forward(
            client, target, method, path, headers, fullBody,
            recoveryRules, canRetry, overrideTarget, headerOverride, headerDelete,
            responseObserver, transformResponse, rewriteErrorResponse, clientModel, outboundProxy,
            pathOverride, responseToolUseIds, threadMintedIdCache, requestDeclaredStream,
            validate, recoverOversized, recoverSize, requestContext, deltaForward, rejection,
          );
        })().catch(() => failForward(client));
        return;
      }
    }
    const allowRecovery = !skipRecovery && (!delta?.sentDelta || deltaResult === 'applied');
    const respHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(upstreamRes.headers)) {
      if (isDeltaHeader(k) || k.toLowerCase() === 'transfer-encoding') continue;
      if (v !== undefined) respHeaders[k] = v;
    }
    const inputItemCount = status >= 400 && logger.warn ? forwardedInputItemCount(pendingBody) : undefined;
    const warnUpstreamRejection = (errorBody: string): void => {
      if (!isUpstreamHttpStatus(upstreamRes.statusCode)) return;
      logger.warn?.('anthropic passthrough upstream response rejected', {
        status,
        reason: classifyUpstreamHttpError(status, errorBody),
        ...(inputItemCount === undefined ? {} : { inputItemCount }),
      });
    };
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

    const candidateRules = !allowRecovery ? [] : recoveryRules.filter((rule) =>
      (rule.statusCodes?.includes(status) ?? (status === 400 || status === 422)) &&
      rule.enabled() && (canRetry || rule.unrecoverableCode),
    );
    const boundedErrorBody = !!rewrite || status === 404 || recoveryRules.some(
      (rule) => rule.boundedErrorBody && rule.statusCodes?.includes(status),
    );
    const recoveryBodyLimit = boundedErrorBody ? RECOVERY_ERROR_BODY_LIMIT_BYTES : Infinity;
    const contentLength = Number(upstreamRes.headers['content-length']);
    const activeRules = contentLength > recoveryBodyLimit ? [] : candidateRules;
    const recover413 = allowRecovery && status === 413 && canRetry && activeRecoverOversized;
    const recoverSize400 = allowRecovery && status === 400 && canRetry && activeRecoverSize;
    if (recover413) {
      const currentBody = pendingBody ?? Buffer.alloc(0);
      const recoverOversizedFn = recover413;
      const beforeRetryFn = activeBeforeRetry;
      const recoveryAbort = new AbortController();
      const abortRecovery = (): void => recoveryAbort.abort();
      clientRes.once('close', abortRecovery);
      const early413Chunks: Buffer[] = [];
      upstreamRes.on('data', (chunk: Buffer) => {
        recordUpstreamChunk(chunk, receivedBytes + chunk.length);
        early413Chunks.push(chunk);
      });
      upstreamRes.once('error', () => undefined);
      upstreamRes.resume();
      setImmediate(() => upstreamReq.destroy());
      void (async () => {
        let recovered: Buffer | null | undefined;
        try { recovered = await recoverOversizedFn(currentBody, recoveryAbort.signal, () => {
          const error = classifyRequestSizeError(decodeBodyForLog(Buffer.concat(early413Chunks), String(upstreamRes.headers['content-encoding'] ?? '')).toString('utf8'));
          return error.kind === 'other' ? { kind: 'request-too-large' } : error;
        }); }
        catch { recovered = undefined; }
        finally { clientRes.off('close', abortRecovery); }
        if (clientRes.destroyed || clientRes.writableEnded) { releasePendingBody(); return; }
        if (recovered && !recovered.equals(currentBody)) {
          try {
            if (beforeRetryFn && !(await beforeRetryFn())) { releasePendingBody(); return; }
          } catch {
            recovered = undefined;
          }
          if (!recovered || clientRes.destroyed || clientRes.writableEnded) { releasePendingBody(); return; }
          logger.info?.('upstream 413 attachment recovery retry', {
            reqId, originalBytes: currentBody.length, recoveredBytes: recovered.length,
          });
          releasePendingBody();
          forward(
            client, target, method, path, headers, recovered,
            recoveryRules, false, overrideTarget, headerOverride,
            headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
            outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
            requestDeclaredStream, beforeRetryFn,
            undefined, undefined, requestContext, deltaForward,
          );
          return;
        }
        releasePendingBody();
        if (!clientRes.headersSent) {
          if (upstreamRes.readableEnded) {
            clientRes.writeHead(413, { ...respHeaders, connection: 'close' });
            clientRes.end(Buffer.concat(early413Chunks));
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
        logger.error?.('upstream response stream error during recovery buffering', logger.isDebugEnabled?.() ? {
          reqId,
          err: String(err),
          reason,
          status,
          bytes: bufferedBytes,
        } : { reason });
        finishClientAfterUpstreamFailure(err);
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
        recordUpstreamChunk(chunk, bufferedBytes);
        chunks.push(chunk);
      };
      const onEnd = async () => {
        if (upstreamResponseTerminal !== null) return;
        upstreamResponseTerminal = 'end';
        if (clientAborted || clientRes.destroyed || upstreamFailureHandled) return;
        const errBody = Buffer.concat(chunks, bufferedBytes);
        const encoding = String(upstreamRes.headers['content-encoding'] ?? '').trim().toLowerCase();
        const decodedErrBody = decodeBodyForLog(
          errBody, encoding, boundedErrorBody ? recoveryBodyLimit : undefined,
        );
        const unreadableRecoveryBody = boundedErrorBody && encoding !== '' && encoding !== 'identity' &&
          decodedErrBody === errBody;
        const decodedText = unreadableRecoveryBody ? '' : decodedErrBody.toString('utf8');
        if (recoverSize400) {
          const currentBody = pendingBody ?? Buffer.alloc(0);
          const recoverSizeFn = recoverSize400;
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
              try { if (beforeRetryFn && !(await beforeRetryFn())) { releasePendingBody(); return; } }
              catch { recovered = null; }
            }
            if (recovered && !recovered.equals(currentBody)) {
              logger.info?.('upstream request size recovery retry', {
                reqId, originalBytes: currentBody.length, recoveredBytes: recovered.length, reason: sizeError.kind,
              });
              releasePendingBody();
              forward(
                client, target, method, path, headers, recovered,
                recoveryRules, false, overrideTarget, headerOverride,
                headerDelete, responseObserver, transformResponse, rewriteErrorResponse, clientModel,
                outboundProxy, pathOverride, responseToolUseIds, threadMintedIdCache,
                requestDeclaredStream, beforeRetryFn,
                undefined, undefined, requestContext, deltaForward,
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
              client,
              target,
              method,
              path,
              headers,
              retryBody,
              rule.followUpRule ? [rule.followUpRule] : recoveryRules,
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
              undefined, undefined, requestContext, deltaForward,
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
            logger.error?.('retry dispatch gate failed', { reqId });
            if (clientRes.destroyed || clientRes.headersSent) return;
            clientRes.writeHead(503, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
              'retry-after': '1',
            });
            clientRes.end(JSON.stringify({
              error: { type: 'proxy_error', message: 'dispatch revalidation failed' },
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
            logger.warn?.('responseObserver threw on buffered recovery response', { reqId, err: String(err) });
          }
        }
        warnUpstreamRejection(decodedText);
        if (logger.isDebugEnabled?.()) {
          const errorType = extractErrorType(decodedErrBody, String(upstreamRes.headers['content-type'] ?? ''));
          const baseCtx: Record<string, unknown> = {
            reqId,
            status,
            contentType: upstreamRes.headers['content-type'],
            bytes: errBody.length,
          };
          if (errorType) baseCtx.errorType = errorType;
          baseCtx.body = dumpBody(decodedErrBody, ERROR_RESPONSE_DUMP_MAX_BYTES);
          logger.warn?.('◀ upstream response (non-2xx)', baseCtx);
        }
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
    let releaseObserverBody: (() => void) | undefined;
    if (responseObserver) {
      try {
        const observerContext = {
          reqId,
          method,
          url: path,
          upstreamBase: formatUpstreamBase(actualTarget),
          status,
          requestHeaders: headers,
          outboundHeaders: actualHeaders,
          responseHeaders: flattenResponseHeaders(upstreamRes.headers),
          requestBody: pendingBody ?? Buffer.alloc(0),
          requestMeta,
        };
        observerSink = responseObserver(observerContext) ?? null;
        releaseObserverBody = () => { observerContext.requestBody = Buffer.alloc(0); };
      } catch (err) {
        observerSink = null;
        logger.warn?.('responseObserver threw on response start', { reqId, err: String(err) });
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
        logger.warn?.('responseObserver threw on data', { reqId, err: String(err) });
      }
    };
    const observerEnd = () => {
      const sink = observerSink;
      observerSink = null;
      if (!sink?.onEnd) return;
      try {
        sink.onEnd();
      } catch (err) {
        logger.warn?.('responseObserver threw on end', { reqId, err: String(err) });
      }
    };
    const observerError = (err: Error) => {
      const sink = observerSink;
      observerSink = null;
      if (!sink?.onError) return;
      try {
        sink.onError(err);
      } catch (observerErr) {
        logger.warn?.('responseObserver threw on error', { reqId, err: String(observerErr) });
      }
    };

    const failStreamingResponse = (
      reason: 'error' | 'aborted' | 'close',
      rawError?: unknown,
    ): void => {
      const isPendingTransformFailure =
        upstreamResponseTerminal === 'end' && pendingResponseTransforms.size > 0;
      if (upstreamResponseTerminal !== null && !isPendingTransformFailure) return;
      if (isPendingTransformFailure) pendingResponseTransforms.clear();
      upstreamResponseTerminal = reason;
      if (delta) requestDeltas.invalidate(delta);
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
      observerError(err);
      logger.error?.('upstream response stream error', logger.isDebugEnabled?.() ? {
        reqId,
        method,
        path: upstreamPathname,
        status,
        err: String(err),
        reason,
        bytes: totalBytes,
        lastChunkBytes,
        lastChunkAt,
      } : { reason });
      finishClientAfterUpstreamFailure(err);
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

    const gateStreamValidity = requestDeclaredStream && status >= 200 && status < 300;
    const STREAM_GATE_PENDING_CAP_BYTES = 64 * 1024;
    const STREAM_GATE_INFERRED_EVENT_CAP_BYTES = 8 * 1024 * 1024;
    const SSE_EVENT_MARKER_RE = /(^|\r?\n)(event|data):/;
    const SSE_PREFIX_RE = /^(?:(?::[^\r\n]*|id:[^\0\r\n]*|retry: ?[0-9]+)?\r?\n)*(?:event|data):/;
    const SSE_DATA_FIELD_RE = /(?:^|\r?\n)data:/;
    const streamGateDecoder = gateStreamValidity && !isCompressed && (isSse || canInferSse)
      ? new TextDecoder()
      : null;
    let streamGateCommitted = false;
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let pendingText = '';
    let inferredSseEventStart = 0;
    let inferredSseBoundarySearchOffset = 0;
    const commitStreamResponse = (): void => {
      if (streamGateCommitted || upstreamFailureHandled || clientAborted || clientRes.destroyed) return;
      let responseBodyTransform: Transform | null = null;
      const releaseStreamBody = !!deltaForward?.fence && status >= 200 && status < 300 && (isSse || gateStreamValidity);
      if (releaseStreamBody) releaseObserverBody?.();
      releaseObserverBody = undefined;
      if (transformResponse && status >= 200 && status < 300) {
        const requestBodyForTransform = pendingBody ?? Buffer.alloc(0);
        releasePendingBody();
        try {
          const transformContext = {
            reqId,
            method,
            url: path,
            upstreamBase: formatUpstreamBase(actualTarget),
            status,
            requestHeaders: headers,
            outboundHeaders: actualHeaders,
            responseHeaders: flattenResponseHeaders(respHeaders),
            requestBody: requestBodyForTransform,
          };
          responseBodyTransform = transformResponse(transformContext) ?? null;
          if (releaseStreamBody) transformContext.requestBody = Buffer.alloc(0);
        } catch (err) {
          upstreamResponseTerminal = 'error';
          const responseError = err instanceof Error ? err : new Error(String(err));
          observerError(responseError);
          upstreamRes.resume();
          finishClientAfterUpstreamFailure(
            responseError,
            `upstream response cannot be adapted safely: ${String(err)}`,
            'response_transform_unavailable',
          );
          return;
        }
      }
      let toolInputSanitizer: Transform | null = null;
      if (sanitizeToolInputStream && status >= 200 && status < 300 && (isSse || canInferSse) && !isCompressed) {
        toolInputSanitizer = createUnparsedToolInputStreamSanitizer();
        delete respHeaders['content-length'];
        toolInputSanitizer.on('error', (err) => failStreamingResponse('error', err));
      }
      if (responseBodyTransform) {
        delete respHeaders['content-length'];
        responseBodyTransform.on('error', (err) => failStreamingResponse('error', err));
        const diagnosticsSource = responseBodyTransform as Partial<ResponseStreamDiagnostics>;
        if (typeof diagnosticsSource.responseStreamDiagnostics === 'function') {
          responseStreamDiagnostics = () => diagnosticsSource.responseStreamDiagnostics?.() ?? {};
        }
      }
      streamGateCommitted = true;
      clientRes.writeHead(status, upstreamRes.statusMessage, respHeaders);
      const responseTransforms = [responseBodyTransform, toolInputSanitizer, toolUseIdRewrite]
        .filter((value): value is Transform => value !== null);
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
        clientRes.on('close', () => responseTransforms.forEach((transform) => transform.destroy()));
        upstreamRes.pipe(responseTransforms[0]);
        for (let index = 0; index < responseTransforms.length; index += 1) {
          responseTransforms[index].pipe(responseTransforms[index + 1] ?? clientRes);
        }
      } else {
        upstreamRes.pipe(clientRes);
      }
    };
    if (!gateStreamValidity) {
      commitStreamResponse();
      if (upstreamFailureHandled) return;
    }

    const rejectInvalidStreamResponse = (code: string, detail: Record<string, unknown>): void => {
      if (delta) requestDeltas.invalidate(delta);
      logger.warn?.('◀ invalid success response to a streaming request → 502', logger.isDebugEnabled?.() ? {
        reqId,
        method,
        path: upstreamPathname,
        status,
        code,
        contentType: upstreamRes.headers['content-type'],
        contentEncoding: upstreamRes.headers['content-encoding'],
        ...detail,
      } : { code });
      finishClientAfterUpstreamFailure(
        new Error(`invalid streaming response (${code})`),
        `upstream returned an invalid success response to a streaming request (${code})`,
        code,
      );
    };

    const scanTerminalSseEvent = (isSse || canInferSse) && !isCompressed && status >= 200 && status < 300;
    let terminalSseEventSeen = false;
    let terminalSseMarkerSeen = false;
    let terminalSseScanTail = '\n';
    const scanChunkForTerminalSseEvent = (chunk: Buffer): void => {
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
      if (!terminalSseEventSeen || !streamGateCommitted || upstreamResponseTerminal !== null) return false;
      upstreamResponseTerminal = 'end';
      pendingResponseTransforms.clear();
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

    const collectErrBody = status >= 400;
    let totalBytes = 0;
    const errBuf: Buffer[] = [];
    let errBufBytes = 0;
    upstreamRes.on('data', (chunk: Buffer) => {
      if (upstreamResponseTerminal !== null) return;
      totalBytes += chunk.length;
      recordUpstreamChunk(chunk, totalBytes);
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
        if (streamGateDecoder) pendingText += streamGateDecoder.decode(chunk, { stream: true });
        if (!isSse) {
          if (canInferSse) {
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
              upstreamResponseTerminal = 'error';
              observerError(new Error(`invalid streaming response (${code})`));
              rejectInvalidStreamResponse(code, { bytes: totalBytes });
              upstreamReq.destroy(new Error(`invalid streaming response (${code})`));
              return;
            }
            if (hasSsePrefix) return;
          }
          if (pendingBytes > STREAM_GATE_PENDING_CAP_BYTES) {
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
        if (SSE_EVENT_MARKER_RE.test(pendingText)) {
          commitStreamResponse();
        } else if (pendingBytes > STREAM_GATE_PENDING_CAP_BYTES) {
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
      upstreamResponseTerminal = 'end';
      if (clientAborted || clientRes.destroyed || upstreamFailureHandled) return;
      if (!streamGateCommitted) {
        observerEnd();
        const detail: Record<string, unknown> = { bytes: totalBytes };
        let code: string;
        if (totalBytes === 0) {
          code = 'empty_stream_response';
        } else if (isSse) {
          code = 'sse_without_events';
        } else {
          code = 'non_sse_stream_response';
          const merged = Buffer.concat(pendingChunks);
          const decoded = decodeBodyForLog(merged, String(upstreamRes.headers['content-encoding'] ?? ''));
          const errorType = extractErrorType(decoded, String(upstreamRes.headers['content-type'] ?? ''));
          if (errorType) detail.errorType = errorType;
        }
        rejectInvalidStreamResponse(code, detail);
        if (forwardLifecycle?.onComplete) {
          notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
        }
        return;
      }
      const baseCtx: Record<string, unknown> = {
        reqId,
        status,
        contentType: upstreamRes.headers['content-type'],
        bytes: totalBytes,
      };
      if (collectErrBody) {
        const debug = logger.isDebugEnabled?.();
        const merged = Buffer.concat(errBuf);
        const decoded = decodeBodyForLog(
          merged,
          String(upstreamRes.headers['content-encoding'] ?? ''),
          debug ? (boundedErrorBody ? recoveryBodyLimit : undefined) : ERROR_RESPONSE_DUMP_MAX_BYTES,
        );
        warnUpstreamRejection(totalBytes === errBufBytes && decoded.length <= ERROR_RESPONSE_DUMP_MAX_BYTES
          ? decoded.toString('utf8')
          : '');
        if (debug) {
          const errorType = extractErrorType(decoded, String(upstreamRes.headers['content-type'] ?? ''));
          if (errorType) baseCtx.errorType = errorType;
          if (decoded !== merged) {
            baseCtx.body = dumpBody(decoded, ERROR_RESPONSE_DUMP_MAX_BYTES);
          } else {
            baseCtx.body = totalBytes > errBufBytes
              ? merged.toString('utf8') + `\n... (truncated, total ${totalBytes} bytes)`
              : dumpBody(merged, ERROR_RESPONSE_DUMP_MAX_BYTES);
          }
          logger.warn?.('◀ upstream response (non-2xx)', baseCtx);
        }
      } else {
        const rejected = status < 200 || status >= 300;
        if (rejected) warnUpstreamRejection('');
        if (!rejected || logger.isDebugEnabled?.()) logger.debug?.('◀ upstream response', baseCtx);
      }
      observerEnd();
      if (forwardLifecycle?.onComplete) {
        notifyForwardLifecycle(() => forwardLifecycle.onComplete?.(status));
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
    if (delta) requestDeltas.invalidate(delta);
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
    const errorCode = (err as NodeJS.ErrnoException | null)?.code;
    logger.error?.('upstream request failed', logger.isDebugEnabled?.() ? {
      reqId,
      err: String(err),
      ...(typeof errorCode === 'string' ? { errorCode } : {}),
      method,
      path: upstreamPathname,
      upstreamOrigin: formatUpstreamOrigin(actualTarget),
      bodyBytes,
      reusedSocket: upstreamReq.reusedSocket,
      elapsedMs: Date.now() - upstreamStartedAt,
      ...(requestTimedOut ? { timedOut: true } : {}),
      ...(outboundProxy ? { viaProxy: outboundProxy.target.url } : {}),
    } : { reason: requestTimedOut ? 'timeout' : 'request-error' });
    if (upstreamResponseTerminal === null) upstreamResponseTerminal = 'error';
    const upstreamError = err instanceof Error ? err : new Error(String(err));
    const failure = describeUpstreamRequestFailure(err, { viaOutboundProxy: Boolean(outboundProxy) });
    finishClientAfterUpstreamFailure(upstreamError, failure.message, failure.code);
  });

  upstreamReq.on('timeout', () => {
    requestTimedOut = true;
    upstreamReq.destroy(new Error('upstream socket timeout'));
  });

  try {
    upstreamReq.end(wireBody);
  } catch (error) {
    if (delta) requestDeltas.invalidate(delta);
    releasePendingBody();
    upstreamResponseTerminal = 'error';
    upstreamFailureHandled = true;
    upstreamReq.destroy();
    throw error;
  } finally {
    wireBody = undefined;
  }
}

function requestModelHint(body: Buffer): { model?: string; requestServiceTier?: string } {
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
  const values: Record<string, string | undefined> = {};
  for (let offset = 0; offset < body.length; offset++) {
    const byte = body[offset];
    if (byte === 34) {
      const end = stringEnd(offset);
      if (depth === 1 && end - offset <= 80) {
        let colon = end + 1;
        while (whitespace(body[colon])) colon++;
        if (body[colon] === 58) {
          const key = JSON.parse(body.toString('utf8', offset, end + 1)) as string;
          if (key === 'model' || key === 'service_tier' || key === 'serviceTier') {
            let value = colon + 1;
            while (whitespace(body[value])) value++;
            values[key] = body[value] === 34 ? JSON.parse(body.toString('utf8', value, stringEnd(value) + 1)) as string : undefined;
          }
        }
      }
      offset = end;
    } else if (byte === 123 || byte === 91) depth++;
    else if (byte === 125 || byte === 93) depth--;
  }
  const serviceTier = values.service_tier || values.serviceTier;
  return { ...(values.model === undefined ? {} : { model: values.model }), ...(serviceTier ? { requestServiceTier: serviceTier } : {}) };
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
): void {
  installResponseGuard(
    res,
    () => (res.statusCode >= 400
      ? new PassThrough()
      : guard.response(res.getHeaders())),
    error => {
      logger.warn?.('response guard rejected upstream payload', { reqId, err: String(error) });
    },
  );
}

interface TransformSettlement {
  markResponseSettled(): void;
  setTransformsCompleted(completed: boolean): void;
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
  const notify = (): void => {
    if (!responseSettled || !transformsCompleted || transformSettlementNotified) return;
    transformSettlementNotified = true;
    for (const transform of transforms) {
      try {
        transform.onRequestSettled?.(reqId);
      } catch (err) {
        logger.warn?.('request transform settlement hook threw', { reqId, err: String(err) });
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
    notify,
  };
}

let managedProxyCount = 0;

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
  const transforms = opts.transformRequest ?? [stripUnparsedToolInput, stripToolUseProviderSpecificFields, stripNonAnthropicFields];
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
      );
      return null;
    }
    let overrideTarget: UpstreamTarget | undefined;
    try {
      overrideTarget = decision?.upstreamOverride
        ? parseUpstream(decision.upstreamOverride)
        : undefined;
    } catch (err) {
      respondRoutingFailure(res, logger, reqId, 502, 'selected upstream invalid', err);
      return null;
    }
    let target = overrideTarget;
    try {
      target ??= resolveTarget();
    } catch (err) {
      respondRoutingFailure(res, logger, reqId, 503, 'default upstream unavailable', err);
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
      logger.warn?.('revalidateBeforeDispatch threw; refusing dispatch', {
        reqId,
        err: err instanceof Error ? err.message : String(err),
      });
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

  const resolveOutboundForTarget = async (
    target: UpstreamTarget,
    reqId: number,
    wsAttempt?: { proxyInstanceId: string; reqId: number; attempt: number },
  ): Promise<ResolvedOutboundProxy | undefined> => {
    const resolver = opts.resolveOutboundProxy;
    if (!resolver) return undefined;
    if (isLoopbackHostname(target.hostname)) return undefined;
    const upstreamOrigin = `${target.protocol}//${formatAuthority(target.hostname, target.port)}`;
    let raw: string | null | undefined;
    try {
      raw = await resolver(upstreamOrigin);
    } catch (err) {
      logger.warn?.('outbound proxy resolver threw — using direct connection', wsAttempt ?? { reqId, err: String(err) });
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
    decodedAtIngress?: boolean;
    hasDuplicateCredentials?: boolean;
  }

  const prepareInboundRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    reqId: number,
    replayStore: ReplaySourceStore,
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
    const logRequestSizeSkip = (
      reason: string,
      body: Buffer,
      error?: unknown,
      imageStats?: InlineImageSourceStats,
      diagnostics?: RequestSizeRecoveryDiagnostics,
    ) => {
      logger.info?.('request size control skipped', {
        reqId, reason, originalBytes: body.length, ...(imageStats ?? summarizeInlineRequestImages(body)),
        ...(error === undefined ? {} : { errorType: errorTypeName(error) }),
        ...(diagnostics ?? {}),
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
      options?: { propagateControlErrors?: boolean; parsedBody?: unknown; spoolSource?: { filePath: string; bytes: number } },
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
        route, signal, allowRemoval: sizeControlEnabled,
        context: options?.propagateControlErrors ? { ...requestCtx, propagateControlErrors: true } : requestCtx,
        ...learned, ...(learned ? { reason: 'learned' } : {}),
      }));
    };
    let sizeControlledAtIngress = false;
    let decodedAtIngress = false;
    let ingressParsedBody: unknown;
    let receiveDiagnostics: RecoverableBodyDiagnostics | undefined;
    let latestRecoveryDiagnostics: RequestSizeRecoveryDiagnostics | undefined;
    const recordRecoveryDiagnostics = (diagnostics: RequestSizeRecoveryDiagnostics) => {
      latestRecoveryDiagnostics = diagnostics;
      return diagnostics;
    };
    const recoverZstdRequest = async (body: import('./oversized-attachments.js').OversizedBody): Promise<Buffer | null> => {
      let currentStage: RequestSizeRecoveryStage = 'decode';
      const baseDiagnostics: RequestSizeRecoveryDiagnostics = {
        encodedBytes: body.bytes,
        receivedBytes: body.bytes,
        receivedSha256: body.receivedSha256 ?? null,
        tempReadBytes: null,
        tempSha256: null,
        tempMatchesReceived: false,
        decodedBytes: null,
        decodedSha256: null,
        processedBytes: null,
        processedSha256: null,
        rawJsonParseable: false,
        stage: currentStage,
        firstFailureStage: null,
        bytes: null,
      };
      const skip = (reason: string, errorType: string | undefined, patch: Partial<RequestSizeRecoveryDiagnostics>) => {
        const diagnostics = { ...baseDiagnostics, ...patch };
        recordRecoveryDiagnostics(diagnostics);
        logger.info?.('request size control skipped', {
          reqId, reason, originalBytes: body.bytes, imageCount: 0,
          ...(errorType ? { errorType } : {}),
          ...diagnostics,
        });
        return null;
      };
      const releaseSlot = tryAcquireDecodingSlot();
      if (!releaseSlot) return skip('encoded-busy', undefined, { stage: 'decode', firstFailureStage: null, rawJsonParseable: false });
      let retained = false;
      try {
        currentStage = 'temp_readback';
        Object.assign(baseDiagnostics, { stage: currentStage });
        let temp: { bytes: number; sha256: string };
        try {
          temp = await digestFile(body.filePath, body.signal);
        } catch (error) {
          return skip('error', errorTypeName(error), { stage: 'temp_readback', firstFailureStage: 'temp_readback', rawJsonParseable: false });
        }
        const tempMatchesReceived = baseDiagnostics.receivedSha256 !== null
          && temp.bytes === body.bytes && temp.sha256 === baseDiagnostics.receivedSha256;
        Object.assign(baseDiagnostics, { tempReadBytes: temp.bytes, tempSha256: temp.sha256, tempMatchesReceived });
        if (!tempMatchesReceived) {
          return skip('error', 'Error', { stage: 'temp_readback', firstFailureStage: 'temp_readback', rawJsonParseable: false });
        }
        currentStage = 'decode';
        Object.assign(baseDiagnostics, { stage: currentStage });
        const decoded = await decodeZstdJsonRequest({
          headers, filePath: body.filePath, bytes: body.bytes, maxBodyBytes, signal: body.signal,
          onInvalidJson: async (raw, parseable) => {
            currentStage = 'json_parse';
            baseDiagnostics.decodedBytes = raw.length;
            baseDiagnostics.decodedSha256 = await sha256HexChunked(raw);
            baseDiagnostics.rawJsonParseable = parseable;
          },
        });
        if (typeof decoded === 'string') {
          return skip(decoded, undefined, { stage: currentStage, firstFailureStage: currentStage });
        }
        Object.assign(baseDiagnostics, {
          decodedBytes: decoded.body.length,
          decodedSha256: await sha256HexChunked(decoded.body),
          rawJsonParseable: true,
          stage: 'json_parse',
        });
        currentStage = 'json_parse';
        const format = requestSizeController!.format?.(requestCtx, decoded.parsed);
        if (!format) return skip('format-unknown', undefined, { stage: 'json_parse', firstFailureStage: null, rawJsonParseable: true });
        currentStage = 'rewrite';
        Object.assign(baseDiagnostics, { stage: currentStage });
        let controlled;
        try {
          controlled = await controlRequestBody(decoded.body, decoded.parsed, format, body.signal, {
            propagateControlErrors: true,
            parsedBody: decoded.parsed,
          });
        } catch (error) {
          const control = readRequestSizeControlDiagnostics(error);
          const failureStage: RequestSizeRecoveryStage = control?.firstFailureStage ?? 'rewrite';
          return skip('error', errorTypeName(error), {
            ...diagnosticsFromControl(control),
            stage: control?.stage ?? failureStage,
            firstFailureStage: failureStage,
            rawJsonParseable: control?.rawJsonParseable ?? (failureStage === 'json_parse' ? false : true),
            processedBytes: control?.processedBytes ?? null,
            processedSha256: control?.processedSha256 ?? null,
            bytes: control?.processedBytes ?? null,
          });
        }
        if (!controlled) {
          return skip('unchanged', undefined, { stage: 'rewrite', firstFailureStage: null, rawJsonParseable: true });
        }
        if (controlled.body.length > maxBodyBytes) {
          const processedSha256 = controlled.diagnostics?.processedSha256 ?? await sha256HexChunked(controlled.body);
          const diagnostics: RequestSizeRecoveryDiagnostics = {
            ...baseDiagnostics,
            ...diagnosticsFromControl(controlled.diagnostics),
            stage: 'output_too_large',
            firstFailureStage: 'output_too_large',
            rawJsonParseable: controlled.diagnostics?.rawJsonParseable ?? true,
            processedBytes: controlled.body.length,
            processedSha256,
            bytes: controlled.body.length,
          };
          recordRecoveryDiagnostics(diagnostics);
          logger.info?.('request size control skipped', {
            reqId, reason: 'error', originalBytes: body.bytes, imageCount: controlled.imageCount,
            errorType: 'RangeError', ...diagnostics,
          });
          return controlled.body;
        }
        await replayStore.spillOrDiscard(controlled.body);
        retained = true;
        delete headers['content-encoding'];
        decodedAtIngress = true;
        sizeControlledAtIngress = true;
        ingressParsedBody = controlled.parsedBody;
        const control = controlled.diagnostics;
        const processedBytes = control?.processedBytes ?? controlled.bytes;
        const processedSha256 = control?.processedSha256 ?? await sha256HexChunked(controlled.body);
        const applied: RequestSizeRecoveryDiagnostics = {
          ...baseDiagnostics,
          ...diagnosticsFromControl(control),
          stage: control?.stage ?? 'serialize',
          firstFailureStage: null,
          rawJsonParseable: control?.rawJsonParseable ?? true,
          processedBytes,
          processedSha256,
          bytes: controlled.bytes,
        };
        recordRecoveryDiagnostics(applied);
        logger.info?.('request size control applied to decoded body', {
          reqId, encodedBytes: body.bytes, originalBytes: controlled.originalBytes, bytes: controlled.bytes,
          removedImages: controlled.removedImages, reason: controlled.reason,
          ...applied,
        });
        return controlled.body;
      } catch (error) {
        return skip('error', errorTypeName(error), {
          stage: currentStage,
          firstFailureStage: currentStage,
          rawJsonParseable: currentStage === 'decode' ? false : baseDiagnostics.rawJsonParseable ?? false,
          processedBytes: null,
          processedSha256: null,
          bytes: null,
        });
      } finally {
        if (!retained) void replayStore.release();
        releaseSlot();
      }
    };
    const ingressRecovery = sizeControlEnabled && requestSizeController
      ? async (body: import('./oversized-attachments.js').OversizedBody): Promise<Buffer | null> => {
        let raw: Buffer | undefined;
        const baseDiagnostics: RequestSizeRecoveryDiagnostics = {
          receivedBytes: body.bytes,
          receivedSha256: body.receivedSha256 ?? null,
          tempReadBytes: null,
          tempSha256: null,
          tempMatchesReceived: false,
          decodedBytes: null,
          decodedSha256: null,
          processedBytes: null,
          processedSha256: null,
          rawJsonParseable: false,
          stage: isZstdEncoded(headers) ? 'decode' : 'temp_readback',
          firstFailureStage: null,
          bytes: null,
        };
        let currentStage: RequestSizeRecoveryStage = isZstdEncoded(headers) ? 'decode' : 'temp_readback';
        try {
          if (isZstdEncoded(headers)) return await recoverZstdRequest(body);
          currentStage = 'temp_readback';
          raw = await readFile(body.filePath);
          const tempBytes = raw.length;
          const tempSha256 = await sha256HexChunked(raw);
          const tempMatchesReceived = baseDiagnostics.receivedSha256 !== null
            && tempBytes === body.bytes && tempSha256 === baseDiagnostics.receivedSha256;
          Object.assign(baseDiagnostics, {
            tempReadBytes: tempBytes,
            tempSha256,
            tempMatchesReceived,
            decodedBytes: tempBytes,
            decodedSha256: tempSha256,
            stage: 'temp_readback',
          });
          if (!tempMatchesReceived) {
            const failed: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: 'temp_readback',
              firstFailureStage: 'temp_readback',
              rawJsonParseable: false,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(failed);
            logRequestSizeSkip('error', raw, undefined, undefined, failed);
            return null;
          }
          currentStage = 'json_parse';
          Object.assign(baseDiagnostics, { stage: currentStage });
          let parsedHint: { model?: string };
          try {
            parsedHint = requestModelHint(raw);
          } catch (error) {
            const failed: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: 'json_parse',
              firstFailureStage: 'json_parse',
              rawJsonParseable: false,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(failed);
            logRequestSizeSkip('error', raw, error, undefined, failed);
            return null;
          }
          const format = requestSizeController.format?.(requestCtx, parsedHint);
          if (!format) {
            const skipped: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: 'json_parse',
              firstFailureStage: null,
              rawJsonParseable: true,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(skipped);
            logRequestSizeSkip('format-unknown', raw, undefined, undefined, skipped);
            return null;
          }
          currentStage = 'rewrite';
          Object.assign(baseDiagnostics, { stage: currentStage });
          let controlled;
          try {
            controlled = await controlRequestBody(raw, parsedHint, format, body.signal, {
              propagateControlErrors: true,
              spoolSource: { filePath: body.filePath, bytes: body.bytes },
            });
          } catch (error) {
            const control = readRequestSizeControlDiagnostics(error);
            const failureStage: RequestSizeRecoveryStage = control?.firstFailureStage ?? 'rewrite';
            const failed: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              ...diagnosticsFromControl(control),
              stage: control?.stage ?? failureStage,
              firstFailureStage: failureStage,
              rawJsonParseable: control?.rawJsonParseable ?? (failureStage === 'json_parse' ? false : true),
              processedBytes: control?.processedBytes ?? null,
              processedSha256: control?.processedSha256 ?? null,
              bytes: control?.processedBytes ?? null,
            };
            recordRecoveryDiagnostics(failed);
            logRequestSizeSkip('error', raw, error, undefined, failed);
            return null;
          }
          if (!controlled) {
            const skipped: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: 'rewrite',
              firstFailureStage: null,
              rawJsonParseable: true,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(skipped);
            logRequestSizeSkip('unchanged', raw, undefined, undefined, skipped);
            return null;
          }
          const control = controlled.diagnostics;
          const processedBytes = control?.processedBytes ?? controlled.bytes;
          const processedSha256 = control?.processedSha256 ?? await sha256HexChunked(controlled.body);
          const applied: RequestSizeRecoveryDiagnostics = {
            ...baseDiagnostics,
            ...diagnosticsFromControl(control),
            stage: control?.stage ?? 'serialize',
            firstFailureStage: null,
            rawJsonParseable: control?.rawJsonParseable ?? true,
            processedBytes,
            processedSha256,
            bytes: controlled.bytes,
          };
          recordRecoveryDiagnostics(applied);
          await replayStore.adoptSpoolFile(body.filePath, body.bytes, raw);
          sizeControlledAtIngress = true;
          ingressParsedBody = controlled.parsedBody;
          logger.info?.('request size control applied from disk spool', {
            reqId, originalBytes: controlled.originalBytes, bytes: controlled.bytes,
            removedImages: controlled.removedImages, reason: controlled.reason,
            ...applied,
          });
          return controlled.body;
        } catch (error) {
          if (raw) {
            const failed: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: currentStage,
              firstFailureStage: baseDiagnostics.firstFailureStage ?? currentStage,
              rawJsonParseable: currentStage === 'json_parse' ? false : baseDiagnostics.rawJsonParseable ?? false,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(failed);
            logRequestSizeSkip('error', raw, error, undefined, failed);
          } else {
            const failed: RequestSizeRecoveryDiagnostics = {
              ...baseDiagnostics,
              stage: currentStage,
              firstFailureStage: currentStage,
              rawJsonParseable: false,
              processedBytes: null,
              processedSha256: null,
              bytes: null,
            };
            recordRecoveryDiagnostics(failed);
            logger.info?.('request size control skipped', {
              reqId, reason: 'error', originalBytes: body.bytes, imageCount: 0,
              errorType: errorTypeName(error), ...failed,
            });
          }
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
        attachResponseGuard(res, requestGuard, logger, reqId);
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
      };
    }

    const declaredBytes = Number(req.headers['content-length'] ?? '');
    const encodedInputLimit = ingressRecovery && isZstdEncoded(headers) ? encodedRequestLimit(maxBodyBytes) : undefined;
    const declaredLimit = ingressRecovery ? encodedInputLimit : requestIngressBytes;
    if (declaredLimit !== undefined && Number.isFinite(declaredBytes) && declaredBytes > declaredLimit) {
      respondRequestTooLarge({
        req, res, logger, reqId, method, url, headers,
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
                ...(latestRecoveryDiagnostics ?? {}),
              });
              return recovered;
            } catch (error) {
              if (error instanceof Error && error.message === 'RECOVERY_STORAGE_EXHAUSTED') throw error;
              logger.warn?.('oversized attachment recovery failed', {
                reqId, errorType: errorTypeName(error), ...(latestRecoveryDiagnostics ?? {}),
              });
              return null;
            }
          }, recoveryAbort.signal, encodedInputLimit, diagnostics => {
            receiveDiagnostics = diagnostics;
          })
        : await collectRequestBody(req, requestIngressBytes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'REQUEST_TOO_LARGE' || msg === 'RECOVERY_STORAGE_EXHAUSTED') {
        const recoveryReason = (err as { recoveryReason?: string }).recoveryReason;
        const diagnostics: RequestSizeRecoveryDiagnostics | undefined = latestRecoveryDiagnostics
          ? { ...latestRecoveryDiagnostics }
          : receiveDiagnostics ? {
            receivedBytes: receiveDiagnostics.receivedBytes,
            receivedSha256: receiveDiagnostics.receivedSha256,
            tempReadBytes: null,
            tempSha256: null,
            tempMatchesReceived: false,
            decodedBytes: null,
            decodedSha256: null,
            processedBytes: null,
            processedSha256: null,
            rawJsonParseable: false,
            stage: 'receive',
            firstFailureStage: 'receive',
            bytes: null,
          } : undefined;
        respondRequestTooLarge({
          req, res, logger, reqId, method, url, headers,
          limitBytes: maxBodyBytes,
          anthropicRequestErrors: opts.anthropicRequestErrors,
          reason: msg === 'RECOVERY_STORAGE_EXHAUSTED' ? 'attachment_recovery_storage_exhausted'
            : recoveryReason === 'attachment_recovery_unavailable' || recoveryReason === 'recovered_body_too_large'
              ? recoveryReason : 'request_body_too_large',
          declaredBytes: null,
          receivedBytes: (err as { receivedBytes?: number }).receivedBytes ?? 0,
          measurement: 'lower-bound',
          attest: opts.attestLocalRequestBodyLimit,
          diagnostics,
        });
        return null;
      }
      logger.warn?.('failed to read request body', { reqId, err: msg });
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
        logger.warn?.('routingTransform threw, using default upstream', { reqId, err: String(err) });
      }
    }
    decision = applyDispatchGate(decision, reqId, requestCtx);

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
              err: String(err),
            });
          }
        }
      }
      if (localRawBody.length > maxBodyBytes) {
        respondRequestTooLarge({
          req, res, logger, reqId, method, url, headers,
          limitBytes: maxBodyBytes,
          declaredBytes: Number.isFinite(declaredBytes) ? declaredBytes : null,
          receivedBytes: localRawBody.length,
          measurement: 'exact',
          attest: opts.attestLocalRequestBodyLimit,
        });
        return null;
      }
      if (logger.isDebugEnabled?.()) {
        logger.debug?.('▶ inbound request from client', {
          reqId,
          method,
          upstreamBase: 'local-handler',
          url,
          bytes: localRawBody.length,
          ...(dumpRequestBody ? { body: dumpBody(localRawBody, DEBUG_REQUEST_DUMP_MAX_BYTES) } : {}),
        });
      }
      await runLocalHandler(
        decision.localHandler,
        { rawBody: localRawBody, parsedBody: localParsedBody, ctx: requestCtx, res },
        logger,
        reqId,
        opts.localResponseObserver,
      );
      return null;
    }
    const route = resolveForwardRoute(decision, res, reqId);
    if (!route) return null;

    const debugOn = logger.isDebugEnabled?.() ?? false;
    if (debugOn) {
      logger.debug?.('▶ inbound request from client', {
        reqId,
        method,
        upstreamBase: formatUpstreamBase(route.target),
        url,
        bytes: rawBody.length,
        ...(dumpRequestBody ? { body: dumpBody(rawBody, DEBUG_REQUEST_DUMP_MAX_BYTES) } : {}),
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
            err: String(err),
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
          );
      if (decision?.transformRequestBody) {
        const rewritten = await decision.transformRequestBody(
          transformed ?? bodyForTransforms,
          transformCtx,
        );
        transformed = rewritten.body;
        if (rewritten.contentType) {
          route.headerOverride = mergeHeadersCaseInsensitive(
            route.headerOverride ?? {},
            { 'content-type': rewritten.contentType },
          );
        }
      }
    } catch (err) {
      logger.warn?.('request transform rejected request', { reqId, err: String(err) });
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
        req, res, logger, reqId, method, url, headers,
        limitBytes: maxBodyBytes,
        declaredBytes: Number.isFinite(declaredBytes) ? declaredBytes : null,
        receivedBytes: outBody.length,
        measurement: 'exact',
        attest: opts.attestLocalRequestBodyLimit,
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

    if (transformed) {
      logger.debug?.('⇄ transformed request body', {
        reqId,
        method,
        url,
        originalBytes: originalRawBodyBytes,
        outBytes: outBody.length,
      });
    }

    const outbound = await resolveOutboundForTarget(route.target, reqId);
    decision = applyDispatchGate(decision, reqId, requestCtx);
    if (decision?.localHandler) {
      void replayStore.release();
      await runLocalHandler(
        decision.localHandler,
        { rawBody, parsedBody: rawParsed, ctx: requestCtx, res },
        logger,
        reqId,
        opts.localResponseObserver,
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
      decodedAtIngress,
      hasDuplicateCredentials: (req.headersDistinct.authorization?.length ?? 0) > 1
        || (req.headersDistinct['x-api-key']?.length ?? 0) > 1
        || hasDuplicateDeltaCredentials(Object.keys(headers)),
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
      decodedAtIngress,
      hasDuplicateCredentials,
    } = prepared;
    const { reqId } = requestCtx;

    const beforeRetry = async (): Promise<boolean> => {
      const gated = applyDispatchGate(decision, reqId, requestCtx, true);
      if (gated?.localHandler) {
        await runLocalHandler(
          gated.localHandler,
          { rawBody: Buffer.alloc(0), parsedBody: undefined, ctx: requestCtx, res },
          logger,
          reqId,
          opts.localResponseObserver,
        );
        return false;
      }
      return true;
    };

    const effectiveHeaderOverride = requestGuard
      ? mergeHeadersCaseInsensitive(route.headerOverride ?? {}, { 'accept-encoding': 'identity' })
      : route.headerOverride;
    const effectiveHeaderDelete = requestGuard && route.headerDelete
      ? route.headerDelete.filter((name) => name.toLowerCase() !== 'accept-encoding')
      : route.headerDelete;

    if (kind === 'simple') {
      forward(
        { clientRes: res, logger, reqId, forwardLifecycle: guardForwardLifecycleObserver(decision?.forwardLifecycle) },
        route.target,
        method,
        url,
        headers,
        outBody,
        opts.recoveryRules ?? [],
        true,
        route.overrideTarget,
        effectiveHeaderOverride,
        effectiveHeaderDelete,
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
    const shouldDecodeZstdForRetry = (body: Buffer) => !decodedAtIngress && !opts.requestSizeRetry
      && isZstdEncoded(headers) && isZstdFrame(body);
    const recoverSize = async (body: Buffer, error: RequestSizeError, signal: AbortSignal): Promise<Buffer | null> => {
      if (!requestSizeController || !sizeControlEnabled || requestSizeController.enabled?.() === false) return null;
      if (error.kind === 'unsupported-image-format') {
        const restored = await requestSizeController.retry?.(body, error, requestCtx, signal);
        return restored && restored.length <= maxBodyBytes ? restored : null;
      }
      const releaseSlot = decodedAtIngress || shouldDecodeZstdForRetry(body) ? tryAcquireDecodingSlot() : undefined;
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
      let source = replaySource ?? body;
      let parsed: unknown;
      let decodedZstd = false;
      if (!replaySource && shouldDecodeZstdForRetry(body)) {
        const decoded = await decodeZstdJsonBuffer({ headers, body, maxBodyBytes, signal });
        if (typeof decoded === 'string') return null;
        source = decoded.body;
        parsed = decoded.parsed;
        decodedZstd = true;
      } else {
        parsed = requestModelHint(source);
      }
      const format = sizeIdentity?.format ?? requestSizeController.format?.(requestCtx, parsed);
      if (!format) return null;
      const imageRoute = sizeIdentity?.route ?? requestSizeController.route?.(requestCtx, parsed) ?? {};
      const key = sizeIdentity?.key ?? requestSizeRouteKey(requestCtx, parsed, format, imageRoute);
      const budgetBody = decodedZstd ? source : body;
      const proposed = requestSizeBudgetAfterRejection(learnedRequestSizeRoutes.get(key), error,
        { bytes: budgetBody.length, images: error.kind === 'image-count' || error.limitCount !== undefined ? countInlineRequestImages(budgetBody) : 0 },
        requestSizeModelFamily(imageRoute.modelId));
      let recovered: Buffer | null;
      const encodedHeader = headers['content-encoding'];
      let completed = false;
      settlement.setTransformsCompleted(false);
      try {
        try {
          if (opts.requestSizeRetry) recovered = await opts.requestSizeRetry(body, error, signal);
          else {
            if (!replaySource && decodedAtIngress) return null;
            if (decodedZstd) delete headers['content-encoding'];
            const controlled = await requestSizeController.control(source, format, {
              route: imageRoute, signal, context: requestCtx, ...proposed, reason: `retry:${error.kind}`, allowRemoval: true,
            });
            if (!controlled) return null;
            signal.throwIfAborted();
            let restored = controlled.body;
            if (requestGuard) restored = requestGuard.transformBody(restored);
            const parsedRestored = restored === controlled.body ? controlled.parsedBody : undefined;
            const bypass = opts.bypassRequestTransforms?.(parsedRestored, transformCtx) === true;
            recovered = bypass ? restored : await runTransforms(restored, contentType, transforms, transformCtx, logger, parsedRestored) ?? restored;
            if (decision?.transformRequestBody) recovered = (await decision.transformRequestBody(recovered, transformCtx)).body;
            if (requestGuard) recovered = requestGuard.transformBody(recovered, transformCtx);
          }
        } finally {
          settlement.setTransformsCompleted(true);
        }
        signal.throwIfAborted();
        if (!recovered || recovered.equals(body) || recovered.length > maxBodyBytes) return null;
        pendingBudget = { key, rule: proposed };
        completed = true;
        return recovered;
      } finally {
        if (decodedZstd && !completed) headers['content-encoding'] = encodedHeader!;
      }
    };

    forward(
      { clientRes: res, logger, reqId, forwardLifecycle },
      route.target,
      method,
      url,
      headers,
      outBody,
      opts.recoveryRules ?? [],
      true,
      route.overrideTarget,
      effectiveHeaderOverride,
      effectiveHeaderDelete,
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
      opts.resolveDeltaContext && !hasDuplicateCredentials ? {
        resolve: opts.resolveDeltaContext,
        isEnabled: () => opts.isRequestDeltaEnabled?.() === true,
        route: decision,
        retried: false,
      } : undefined,
    );
  };

  const server: Server = createServer((req, res) => {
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

    void prepareInboundRequest(req, res, reqId, replayStore)
      .finally(() => settlement.setTransformsCompleted(true))
      .then(prepared => {
        if (!prepared) {
          void replayStore.release();
          return;
        }
        dispatchPreparedForward(prepared, res, settlement, replayStore);
      })
      .catch(() => failForward({ clientRes: res, logger, reqId }));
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

    const webSocketCtx = { url, headers, upstreamBase: formatUpstreamBase(target) };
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
          const prepared = await opts.prepareWebSocketRequest(webSocketCtx);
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
      const upgradeHeaders = Object.fromEntries(Object.entries(outboundHeaders).filter(([name]) => !isDeltaHeader(name)));

      logger.info?.('▶ upgrade to upstream', {
        ...attempt, viaProxy: Boolean(outbound),
      });

      const upstreamReq = reqFn({
        hostname: target.hostname,
        port: target.port,
        method: req.method ?? 'GET',
        path: upstreamPath,
        headers: {
          ...upgradeHeaders,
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
        try { guarded = preparedTransforms?.() ?? opts.webSocketTransforms?.(webSocketCtx); }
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
  if (opts.resolveDeltaContext) {
    managedProxyCount++;
    server.once('close', () => {
      if (--managedProxyCount === 0) requestDeltas.clear();
    });
  }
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
      outboundAgentPool.destroy();
      learnedRequestSizeRoutes.clear();
      provenWebSocketHandshakes.clear();
      await Promise.all(Array.from(activeReplayStores, store => store.release()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
