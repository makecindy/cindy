import {
  decodeDatagrams, encodeDatagrams, MAX_CONTROL_BYTES, MAX_FRAME_BYTES, MAX_MEDIA_BINARY_CHUNK_BYTES, requestPayload,
  delegationRequestPolicyValid, type Delegation, type DelegationRequest, type DeviceCertificate, type DeviceView,
  INSTANCE_HEADER, RECONNECT_NOTICE,
  guestRequestPath, delegationVisibleTo, stripTrailingSlashes,
  MEDIA_TRANSFER_DIRECT, MEDIA_TRANSFER_HEADER,
  DIRECT_READ_HEDGE_DELAY_MS, DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS, DIRECT_UPLOAD_FALLBACK_TIMEOUT_MS, DIRECT_UPLOAD_PROBE_CHUNK_BYTES, DIRECT_UPLOAD_PROBE_THRESHOLD_BYTES,
  DirectMediaRouteState, directUploadPrimaryCutoffMs, isSlowDirectUpload, parseDirectMediaGrant, type DirectMediaGrant, type DirectMediaRequest,
  AgentNetClockOffsetStore, extractDateHeader, sharedAgentNetClockOffsets,
} from '@cindy/agent-net-protocol';
import { concatBytes, fromBase64Url, toBase64Url, utf8 } from './portableBytes.js';
import { relayProbeTimeoutMs } from './relayDialBudget.js';
import { SocketEvents } from './socketEvents.js';
import type { ControllerProbe, SocketClient, SocketUplink, UplinkOptions } from './socketPorts.js';

const UDP_RELAY_HEADER = 'x-agent-net-udp';
const UDP_RELAY_VERSION = '2';
function udpCredentialsAllowed(wsUrl: string): boolean {
  return /^wss:\/\//i.test(wsUrl) || /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(wsUrl);
}
function udpCredentials(value: unknown): { session: Uint8Array; key: Uint8Array; probe?: boolean } | null {
  if (!value || typeof value !== 'object') return null;
  const { session, key, probe } = value as { session?: unknown; key?: unknown; probe?: unknown };
  if (typeof session !== 'string' || typeof key !== 'string') return null;
  try {
    const sessionBytes = fromBase64Url(session), keyBytes = fromBase64Url(key);
    if (sessionBytes.length !== 8 || keyBytes.length !== 32) return null;
    return probe === true ? { session: sessionBytes, key: keyBytes, probe: true } : { session: sessionBytes, key: keyBytes };
  } catch { return null; }
}

export interface AgentNetSigner {
  readonly identity: { deviceId: string; signingKey: string; transportKey: string };
  sign(text: string): Promise<string>;
  random(): Promise<string>;
}
export class PortableAgentNetClientError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryDelayMs?: number) { super(code); }
}

function requestError(response: Response, result: unknown, fallback: string): PortableAgentNetClientError {
  const code = (result as { error?: { code?: unknown } } | null)?.error?.code;
  const retryAfter = response.headers.get('retry-after')?.trim();
  let delay: number | undefined;
  if (retryAfter && (response.status === 429 || response.status === 503)) {
    const serverTime = Date.parse(response.headers.get('date') ?? '');
    const ms = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
      : Date.parse(retryAfter) - (Number.isFinite(serverTime) ? serverTime : Date.now());
    if (Number.isFinite(ms)) delay = Math.min(1500, Math.max(200, ms));
  }
  return new PortableAgentNetClientError(response.status, typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : fallback, delay);
}

function waitForChunkRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new Error('MEDIA_CANCELLED')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, delay);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  });
}

interface ChunkReceipt { received: number; complete: boolean }
export interface BinarySocket {
  readyState: number;
  bufferedAmount: number;
  binaryType: string;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: { message?: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}
export interface PortableClientOptions {
  relayUdpEnabled?(): boolean;
  assertCurrent(): void;
  sha256(data: Uint8Array): string;
  md5?(data: Uint8Array): Uint8Array;
  verifyCertificate(root: string, certificate: unknown, now?: number): certificate is DeviceCertificate;
  verifyDelegation?(root: string, delegation: unknown): delegation is Delegation;
  createWebSocket(url: string, headers: Record<string, string>): BinarySocket;
  fetch?: typeof fetch;
  directUpload?: (
    target: DirectMediaRequest,
    body: Uint8Array,
    options: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<{ status: number }>;
  ownerPinnedHttp?: boolean;
  delegation?: Delegation;
  mediaRoute?: DirectMediaRouteState;
  clockOffsets?: AgentNetClockOffsetStore;
  directReadHeaderTimeoutMs?: number;
  directReadBodyTimeoutMs?: number;
  directReadHedgeDelayMs?: number;
  directUploadTimeoutMs?: number;
  directUploadPrimaryCutoffMs?: (bytes: number) => number;
  now?: () => number;
}

const STORAGE_UNREACHABLE = Symbol('storage unreachable');

function fetchBody(body: Uint8Array): Uint8Array<ArrayBuffer> {
  if (body.buffer instanceof ArrayBuffer && body.byteOffset === 0 && body.byteLength === body.buffer.byteLength) {
    return body as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(body);
}
const DIRECT_STORAGE_RETRY_MS = 10 * 60_000;
const DIRECT_READ_HEADER_TIMEOUT_MS = 6_000;
const DIRECT_READ_BODY_IDLE_TIMEOUT_MS = 60_000;
const RELAY_QUEUE_STALL_MS = 1_000;
const RELAY_SEND_DEAD_MS = 45_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const SLOW_HANDSHAKE_TIMEOUT_MS = 20_000;
const SLOW_HANDSHAKE_AFTER_TIMEOUTS = 2;
function isRetryableDirectStatus(status: number | undefined): boolean {
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}
function isNonRetryableReadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return message === 'INVALID_MEDIA_RANGE'
    || message === 'INVALID_MEDIA_CHUNK'
    || message === 'INVALID_MEDIA_HEADER'
    || message === 'MEDIA_CANCELLED'
    || message === 'MEDIA_CLOSED'
    || message === 'AGENT_NET_OWNER_CHANGED';
}
function readChunkWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  abortSignal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (abortSignal.aborted) return Promise.reject(abortSignal.reason ?? new Error('ABORTED'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortSignal.reason ?? new Error('ABORTED'));
    abortSignal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (chunk) => { abortSignal.removeEventListener('abort', onAbort); resolve(chunk); },
      (error) => { abortSignal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}
async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) return concatBytes(chunks) as Uint8Array<ArrayBuffer>;
    chunks.push(next.value);
  }
}
type TrackedStream = { stream: ReadableStream<Uint8Array>; used: boolean };
function trackStreamUse(source: ReadableStream<Uint8Array>): TrackedStream {
  const reader = source.getReader();
  const state: TrackedStream = {
    used: false,
    stream: new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        state.used = true;
        const next = await reader.read();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: (reason) => {
        state.used = true;
        void reader.cancel(reason).catch(() => undefined);
      },
    }, { highWaterMark: 0 }),
  };
  return state;
}
function responseWithStream(source: Response, stream: ReadableStream<Uint8Array>): Response {
  const init = { status: source.status, statusText: source.statusText, headers: source.headers };
  const native = new Response(stream, init);
  if (typeof native.body?.getReader === 'function') return native;
  const response = new Response(null, init);
  let current = trackStreamUse(stream);
  const assertUnused = () => {
    if (current.used || current.stream.locked) throw new TypeError('Already read');
  };
  const read = async () => {
    assertUnused();
    current.used = true;
    return readStreamBytes(current.stream);
  };
  const text = async () => new TextDecoder().decode(await read());
  return Object.defineProperties(response, {
    body: { get: () => current.stream },
    bodyUsed: { get: () => current.used },
    arrayBuffer: { value: async () => (await read()).buffer },
    text: { value: text },
    json: { value: async () => JSON.parse(await text()) },
    blob: { value: async () => new Response(await read(), init).blob() },
    clone: { value: () => {
      assertUnused();
      const [own, copy] = current.stream.tee();
      current = trackStreamUse(own);
      return responseWithStream(source, copy);
    } },
  });
}
function prependFirstChunkResponse(
  response: Response,
  firstChunk: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: AbortController,
): Response {
  let pendingFirst: Uint8Array | null = firstChunk;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = reader;
  const stream = new ReadableStream<Uint8Array>({
    pull: async (streamController) => {
      if (pendingFirst !== null) {
        const chunk = pendingFirst;
        pendingFirst = null;
        if (chunk.byteLength > 0) {
          streamController.enqueue(chunk);
          return;
        }
      }
      if (!activeReader) { streamController.close(); return; }
      const next = await readChunkWithSignal(activeReader, controller.signal);
      if (next.done) {
        activeReader = null;
        streamController.close();
        return;
      }
      streamController.enqueue(next.value);
    },
    cancel: async () => {
      pendingFirst = null;
      controller.abort();
      const current = activeReader;
      activeReader = null;
      if (current) await current.cancel().catch(() => undefined);
    },
  });
  return responseWithStream(response, stream);
}
type DirectUploadAttempt =
  | { ok: true; elapsedMs: number }
  | { ok: false; rejected?: PortableAgentNetClientError; unreachable: boolean; retryable: boolean };
type DirectReadHeaderOutcome =
  | { kind: 'ok'; response: Response }
  | { kind: 'refused'; response: Response }
  | { kind: 'httpError'; status: number }
  | { kind: 'unreachable' };
export class PortableAgentNetClient implements SocketClient {
  readonly base: string;
  readonly identity: AgentNetSigner['identity'];
  get delegation(): Delegation | undefined { return this.options.delegation; }
  private activeCertificate: DeviceCertificate;
  private readonly directUploads = new Map<string, { preferAccelerate: boolean }>();
  private readonly directReads = new Map<string, { grant: DirectMediaGrant; until: number }>();
  private readonly mediaRoute: DirectMediaRouteState;
  private readonly clockOffsets: AgentNetClockOffsetStore;
  private seenRouteGeneration: number;
  private directUnreachableUntil = 0;
  private handshakeTimeoutStreak = 0;
  get certificate(): DeviceCertificate { return this.activeCertificate; }
  constructor(base: string, private signer: AgentNetSigner, certificate: DeviceCertificate,
    readonly rootPublicKey: string, readonly options: PortableClientOptions) {
    const url = new URL(base);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && (options.ownerPinnedHttp || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))) {
      throw new Error('SECURE_AGENT_NET_URL_REQUIRED');
    }
    this.base = stripTrailingSlashes(base);
    this.mediaRoute = options.mediaRoute ?? new DirectMediaRouteState(options.now ?? Date.now);
    this.clockOffsets = options.clockOffsets ?? sharedAgentNetClockOffsets;
    this.seenRouteGeneration = this.mediaRoute.generation;
    this.identity = signer.identity;
    const d = options.delegation;
    if (!options.verifyCertificate(rootPublicKey, certificate) || (!d && (certificate.deviceId !== this.identity.deviceId
      || certificate.signingKey !== this.identity.signingKey || certificate.transportKey !== this.identity.transportKey))
      || (d && (!options.verifyDelegation?.(rootPublicKey, d) || d.guestDeviceId !== this.identity.deviceId
        || d.guestSigningKey !== this.identity.signingKey || d.guestTransportKey !== this.identity.transportKey
        || d.issuerCertificate.signature !== certificate.signature))) {
      throw new Error('IDENTITY_CERTIFICATE_MISMATCH');
    }
    this.activeCertificate = Object.freeze({ ...certificate });
  }
  replaceCredentials(signer: AgentNetSigner, certificate: DeviceCertificate): void {
    this.options.assertCurrent();
    if (!this.options.verifyCertificate(this.rootPublicKey, certificate)
      || certificate.networkId !== this.certificate.networkId || certificate.subject !== this.certificate.subject
      || certificate.deviceId !== this.identity.deviceId || certificate.signingKey !== this.identity.signingKey
      || certificate.transportKey !== this.identity.transportKey || signer.identity.deviceId !== this.identity.deviceId
      || signer.identity.signingKey !== this.identity.signingKey || signer.identity.transportKey !== this.identity.transportKey) {
      throw new Error('AGENT_NET_IDENTITY_CHANGED');
    }
    this.signer = signer; this.activeCertificate = Object.freeze({ ...certificate });
  }
  path(resource: string): string { return '/api/agent-net' + (this.delegation ? '/guest' : '') + resource; }
  clockOffsetStore(): AgentNetClockOffsetStore { return this.clockOffsets; }
  clockOffsetMs(): number { return this.clockOffsets.offsetMs(this.base); }
  proofNow(): number {
    return this.clockOffsets.proofNow(this.base);
  }
  syncClockOffsetFromDate(rawDate: string | null | undefined, signedOffsetMs?: number): boolean {
    return this.clockOffsets.syncFromDateHeader(this.base, rawDate, signedOffsetMs);
  }
  private syncClockOffset(response: Response, signedOffsetMs?: number): boolean {
    if (response.redirected) {
      return signedOffsetMs !== undefined && this.clockOffsets.hasDiverged(this.base, signedOffsetMs);
    }
    return this.syncClockOffsetFromDate(extractDateHeader(response.headers), signedOffsetMs);
  }
  async header(method: string, path: string, body: string | Uint8Array = '', now = this.proofNow()): Promise<string> {
    this.options.assertCurrent();
    const entropy = await this.signer.random();
    this.options.assertCurrent();
    if (fromBase64Url(entropy).length < 18) throw new Error('INVALID_NATIVE_RANDOM');
    const plain = { at: now, nonce: entropy.slice(0, 24) };
    const hash = this.options.sha256(typeof body === 'string' ? utf8(body) : body);
    const signature = await this.signer.sign(requestPayload(method, this.delegation ? guestRequestPath(path, this.delegation.networkId, this.delegation.id) : path, hash, plain));
    this.options.assertCurrent();
    return (this.delegation ? 'AgentNetGuest ' : 'AgentNet ') + toBase64Url(utf8(JSON.stringify({
      ...(this.delegation ? { networkId: this.delegation.networkId, delegationId: this.delegation.id } : { certificate: this.certificate }), proof: { ...plain, signature } })));
  }
  async request<T = Record<string, unknown>>(method: string, resource: string, input?: unknown, options?: { signal?: AbortSignal; assertCurrent?(): void; retryClockSkew?: boolean }): Promise<T> {
    return this.requestWithClockRetry<T>(method, resource, input, options, options?.retryClockSkew === false);
  }
  private async requestWithClockRetry<T = Record<string, unknown>>(method: string, resource: string, input: unknown, options: { signal?: AbortSignal; assertCurrent?(): void; retryClockSkew?: boolean } | undefined, retriedClockSkew: boolean): Promise<T> {
    const path = this.path(resource), body = input === undefined ? '' : JSON.stringify(input);
    const signedOffset = this.clockOffsetMs();
    const authorization = await this.header(method, path, body);
    this.options.assertCurrent();
    options?.assertCurrent?.();
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10_000);
    const abort = () => controller.abort();
    if (options?.signal?.aborted) controller.abort();
    else options?.signal?.addEventListener('abort', abort, { once: true });
    const readTransport = async <R>(read: () => Promise<R>, response?: Response): Promise<R> => {
      try { return await read(); }
      catch (error) {
        this.options.assertCurrent();
        if (!options?.signal?.aborted) {
          if (response && !response.ok) throw requestError(response, undefined, 'AGENT_NET_REQUEST_FAILED');
          if (controller.signal.aborted) throw new PortableAgentNetClientError(0, 'AGENT_NET_REQUEST_TIMEOUT');
          if (error instanceof TypeError || (error as { name?: unknown } | null)?.name === 'AbortError') {
            throw new PortableAgentNetClientError(0, 'AGENT_NET_NETWORK_ERROR');
          }
        }
        throw error;
      }
    };
    let shouldRetryClockSkew = false;
    try {
      const response = await readTransport(() => (this.options.fetch ?? fetch)(this.base + path, {
        method, headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}), redirect: 'error', signal: controller.signal,
      }));
      this.options.assertCurrent();
      const clockAdjusted = this.syncClockOffset(response, signedOffset);
      const result: unknown = await readTransport(() => response.json(), response);
      this.options.assertCurrent();
      if (!response.ok) {
        const err = requestError(response, result, 'AGENT_NET_REQUEST_FAILED');
        if (!retriedClockSkew && response.status === 401 && err.code === 'PROOF_INVALID' && clockAdjusted) {
          shouldRetryClockSkew = true;
        } else {
          throw err;
        }
      } else {
        return result as T;
      }
    } finally {
      clearTimeout(timer); options?.signal?.removeEventListener('abort', abort);
    }
    if (shouldRetryClockSkew) {
      return this.requestWithClockRetry<T>(method, resource, input, options, true);
    }
    throw new PortableAgentNetClientError(401, 'PROOF_INVALID');
  }
  trustedDirectory(devices: DeviceView[], delegations: Delegation[], requests: DelegationRequest[] = []): boolean {
    return devices.every(view => {
      const c = view?.certificate;
      return c && this.options.verifyCertificate(this.rootPublicKey, c, c.issuedAt) && c.issuedAt <= Date.now() + 30_000
        && c.networkId === this.certificate.networkId && c.subject === this.certificate.subject;
    }) && delegations.every(delegation => this.options.verifyDelegation?.(this.rootPublicKey, delegation)
      && delegation.networkId === this.certificate.networkId && delegationVisibleTo(delegation, this.identity, this.delegation))
      && requests.length <= 512 && (!this.delegation || requests.length === 0)
      && requests.every(request => delegationRequestPolicyValid(request, this.certificate));
  }
  async directory(signal?: AbortSignal): Promise<DeviceView[]> {
    const result = await this.request<{ rootPublicKey: string; devices: DeviceView[] }>('GET', '/directory', undefined, signal ? { signal } : undefined);
    if (result.rootPublicKey !== this.rootPublicKey || !Array.isArray(result.devices) || !this.trustedDirectory(result.devices, [])) {
      throw new Error('UNTRUSTED_DIRECTORY');
    }
    return result.devices;
  }
  private async mediaRequest<T>(method: string, resource: string, consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>, body?: Uint8Array, range?: string, signal?: AbortSignal,
    extraHeaders: Record<string, string> = {}, beforeSend?: () => void): Promise<T> {
    return this.mediaRequestWithClockRetry(method, resource, consume, body, range, signal, extraHeaders, beforeSend, false);
  }
  private async mediaRequestWithClockRetry<T>(method: string, resource: string, consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>, body: Uint8Array | undefined, range: string | undefined, signal: AbortSignal | undefined,
    extraHeaders: Record<string, string>, beforeSend: (() => void) | undefined, retriedClockSkew: boolean, deadlineAt?: number): Promise<T> {
    const path = this.path(resource), signedOffset = this.clockOffsetMs(), authorization = await this.header(method, path, body);
    this.options.assertCurrent();
    beforeSend?.();
    const activeDeadline = deadlineAt ?? performance.now() + 60_000;
    const remainingMs = activeDeadline - performance.now();
    if (remainingMs <= 0) throw new PortableAgentNetClientError(0, 'AGENT_NET_REQUEST_TIMEOUT');
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), remainingMs);
    const onByteProgress = (bytes: number) => {
      if (controller.signal.aborted || !Number.isFinite(bytes) || bytes <= 0) return;
      clearTimeout(timer); timer = setTimeout(() => controller.abort(), 60_000);
    };
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
    let shouldRetryClockSkew = false;
    try {
      const response = await (this.options.fetch ?? fetch)(this.base + path, { method, headers: { authorization,
        ...(body ? { 'content-type': 'application/octet-stream', 'x-agent-net-content-sha256': this.options.sha256(body) } : {}),
        ...(range ? { range } : {}), ...extraHeaders }, ...(body ? { body: fetchBody(body) } : {}), redirect: 'error', signal: controller.signal });
      this.options.assertCurrent();
      const clockAdjusted = this.syncClockOffset(response, signedOffset);
      if (!response.ok) {
        const errorBody: unknown = await response.json().catch(() => undefined);
        this.options.assertCurrent();
        if (signal?.aborted) throw new Error('MEDIA_CANCELLED');
        const err = requestError(response, errorBody, 'AGENT_NET_MEDIA_REQUEST_FAILED');
        if (!retriedClockSkew && response.status === 401 && err.code === 'PROOF_INVALID' && clockAdjusted && activeDeadline - performance.now() > 0) {
          shouldRetryClockSkew = true;
        } else {
          throw err;
        }
      } else {
        const result = await consume(response, onByteProgress); this.options.assertCurrent(); return result;
      }
    } catch (error) {
      if (method !== 'PUT' || error instanceof PortableAgentNetClientError) throw error;
      this.options.assertCurrent();
      beforeSend?.();
      if (signal?.aborted) throw new Error('MEDIA_CANCELLED');
      if (controller.signal.aborted) throw new PortableAgentNetClientError(0, 'AGENT_NET_REQUEST_TIMEOUT');
      if (error instanceof TypeError || (error as { name?: unknown } | null)?.name === 'AbortError') {
        throw new PortableAgentNetClientError(0, 'AGENT_NET_NETWORK_ERROR');
      }
      throw error;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      controller.abort();
    }
    if (shouldRetryClockSkew) {
      return this.mediaRequestWithClockRetry(method, resource, consume, body, range, signal, extraHeaders, beforeSend, true, activeDeadline);
    }
    throw new PortableAgentNetClientError(401, 'PROOF_INVALID');
  }
  async createMedia(recipient: string, size: number, signal?: AbortSignal): Promise<{ id: string; chunkBytes: number }> {
    const created = await this.request<{ id: string; chunkBytes: number; transfer?: unknown; preferAccelerate?: unknown }>('POST', '/media', {
      recipient, size, chunkFormat: 'binary-v1', ...(this.options.md5 && this.directReachable() ? { transfer: MEDIA_TRANSFER_DIRECT } : {}),
    }, { signal });
    if (created.transfer === MEDIA_TRANSFER_DIRECT && this.options.md5) {
      if (this.directUploads.size >= 64) this.directUploads.delete(this.directUploads.keys().next().value!);
      this.directUploads.set(created.id, { preferAccelerate: created.preferAccelerate === true });
    }
    return { id: created.id, chunkBytes: created.chunkBytes };
  }
  private nowMs(): number { return this.options.now ? this.options.now() : Date.now(); }
  private syncRouteGeneration(): void {
    const generation = this.mediaRoute.generation;
    if (generation !== this.seenRouteGeneration) {
      this.seenRouteGeneration = generation;
      this.directUnreachableUntil = 0;
      this.directReads.clear();
    }
  }
  private directReachable(): boolean {
    this.syncRouteGeneration();
    return this.nowMs() >= this.directUnreachableUntil;
  }
  private directUnreachable(): void { this.directUnreachableUntil = this.nowMs() + DIRECT_STORAGE_RETRY_MS; this.directReads.clear(); }
  resetMediaRoutes(): void {
    this.mediaRoute.reset();
    this.seenRouteGeneration = this.mediaRoute.generation;
    this.directUnreachableUntil = 0;
    this.directReads.clear();
  }
  directUploadChunkLimit(id: string, chunkBytes: number, totalSize: number, written: number): number {
    const upload = this.directUploads.get(id);
    if (
      written === 0
      && totalSize > DIRECT_UPLOAD_PROBE_THRESHOLD_BYTES
      && upload
      && this.mediaRoute.shouldProbeFirstChunk(upload.preferAccelerate)
    ) {
      return Math.min(chunkBytes, DIRECT_UPLOAD_PROBE_CHUNK_BYTES);
    }
    return chunkBytes;
  }
  private directGrant(value: unknown): DirectMediaGrant {
    return parseDirectMediaGrant(value, new URL(this.base).protocol === 'http:');
  }
  private async sendDirectUpload(
    target: DirectMediaRequest,
    body: Uint8Array,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<DirectUploadAttempt> {
    this.options.assertCurrent();
    const startedAt = this.nowMs();
    if (this.options.directUpload) {
      let result: { status: number };
      try {
        result = await this.options.directUpload(target, body, { timeoutMs, signal });
      } catch (error) {
        if (signal?.aborted) throw error;
        this.options.assertCurrent();
        return { ok: false, unreachable: true, retryable: true };
      }
      this.options.assertCurrent();
      if (result.status >= 200 && result.status < 300) {
        return { ok: true, elapsedMs: Math.max(0, this.nowMs() - startedAt) };
      }
      const rejected = new PortableAgentNetClientError(result.status, 'MEDIA_STORAGE_REJECTED');
      return { ok: false, rejected, unreachable: false, retryable: isRetryableDirectStatus(result.status) };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
    try {
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(target.url, {
          method: target.method,
          headers: target.headers,
          body: fetchBody(body),
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        this.options.assertCurrent();
        return { ok: false, unreachable: true, retryable: true };
      }
      this.options.assertCurrent();
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return { ok: true, elapsedMs: Math.max(0, this.nowMs() - startedAt) };
      const rejected = requestError(response, undefined, 'MEDIA_STORAGE_REJECTED');
      return { ok: false, rejected, unreachable: false, retryable: isRetryableDirectStatus(response.status) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  }
  private async putDirectMediaChunk(id: string, offset: number, body: Uint8Array, signal: AbortSignal | undefined,
    guard: () => void): Promise<ChunkReceipt | PortableAgentNetClientError | typeof STORAGE_UNREACHABLE> {
    this.syncRouteGeneration();
    const resource = '/media/' + encodeURIComponent(id);
    const md5 = toBase64Url(this.options.md5!(body)).replace(/-/g, '+').replace(/_/g, '/') + '==';
    let grant: DirectMediaGrant;
    try {
      const response = await this.request<{ request?: unknown; accelerate?: unknown; preferAccelerate?: unknown }>('POST', resource + '/upload', { offset, size: body.length, md5 }, { signal, assertCurrent: guard });
      grant = this.directGrant(response);
    } catch (error) {
      if (error instanceof PortableAgentNetClientError && (error.status === 429 || error.status === 503)) return error;
      throw error;
    }
    guard();
    const noAccelerateTimeoutMs = this.options.directUploadTimeoutMs ?? DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS;
    const fallbackTimeoutMs = this.options.directUploadTimeoutMs ?? DIRECT_UPLOAD_FALLBACK_TIMEOUT_MS;
    const primaryCutoffMs = this.options.directUploadPrimaryCutoffMs
      ? this.options.directUploadPrimaryCutoffMs(body.length)
      : directUploadPrimaryCutoffMs(body.length);
    const useAccelerateFirst = !!grant.accelerate && this.mediaRoute.prefersAccelerate(grant.preferAccelerate);
    const firstTarget = useAccelerateFirst ? grant.accelerate! : grant.request;
    const firstTimeoutMs = !grant.accelerate
      ? noAccelerateTimeoutMs
      : useAccelerateFirst
        ? fallbackTimeoutMs
        : primaryCutoffMs;
    const firstAttempt = await this.sendDirectUpload(firstTarget, body, firstTimeoutMs, signal);
    guard();
    let result = await this.request<ChunkReceipt>('POST', resource + '/commit', undefined, { signal, assertCurrent: guard });
    guard();
    if (result.received === offset + body.length) {
      if (useAccelerateFirst) this.mediaRoute.noteAccelerateHealthy();
      else this.mediaRoute.notePrimaryUploadOutcome(body.length, firstAttempt.ok ? firstAttempt.elapsedMs : 0, !!grant.accelerate);
      if (result.complete) this.directUploads.delete(id);
      return result;
    }
    let primaryAttempt: DirectUploadAttempt | undefined = useAccelerateFirst ? undefined : firstAttempt;
    if (result.received === offset && grant.accelerate && !firstAttempt.ok && (useAccelerateFirst || firstAttempt.retryable)) {
      const secondTarget = useAccelerateFirst ? grant.request : grant.accelerate;
      if (useAccelerateFirst) this.mediaRoute.clearAccelerate();
      const secondAttempt = await this.sendDirectUpload(secondTarget, body, fallbackTimeoutMs, signal);
      if (useAccelerateFirst) primaryAttempt = secondAttempt;
      guard();
      result = await this.request<ChunkReceipt>('POST', resource + '/commit', undefined, { signal, assertCurrent: guard });
      guard();
      if (result.received === offset + body.length) {
        if (useAccelerateFirst) this.mediaRoute.notePrimaryHealthy();
        else this.mediaRoute.preferAccelerate();
        if (result.complete) this.directUploads.delete(id);
        return result;
      }
    }
    const finalAttempt = primaryAttempt ?? firstAttempt;
    if (!finalAttempt.ok && finalAttempt.unreachable && result.received === offset) {
      this.directUploads.delete(id); this.directUnreachable();
      return STORAGE_UNREACHABLE;
    }
    const rejected = !finalAttempt.ok ? finalAttempt.rejected : undefined;
    if (result.received === offset && (rejected?.status === 429 || rejected?.status === 503)) return rejected;
    if (result.received !== offset + body.length) throw rejected ?? new PortableAgentNetClientError(0, 'MEDIA_OFFSET_MISMATCH');
    if (result.complete) this.directUploads.delete(id);
    return result;
  }
  async putMediaChunk(id: string, offset: number, body: Uint8Array, signal?: AbortSignal, assertCurrent?: () => void): Promise<ChunkReceipt> {
    if (!Number.isSafeInteger(offset) || offset < 0 || body.length < 1 || body.length > MAX_MEDIA_BINARY_CHUNK_BYTES) throw new Error('INVALID_MEDIA_CHUNK');
    const guard = () => {
      this.options.assertCurrent();
      assertCurrent?.();
      if (signal?.aborted) throw new Error('MEDIA_CANCELLED');
    };
    const write = async (): Promise<ChunkReceipt | PortableAgentNetClientError> => {
      guard();
      if (this.directUploads.has(id)) {
        const result = await this.putDirectMediaChunk(id, offset, body, signal, guard);
        if (result !== STORAGE_UNREACHABLE) return result;
      }
      try {
        return await this.mediaRequest<ChunkReceipt>('PUT', '/media/' + encodeURIComponent(id) + '?offset=' + offset,
          response => response.json(), body, undefined, signal, {}, guard);
      } catch (error) {
        if (error instanceof PortableAgentNetClientError &&
          ((error.status === 429 && (error.code === 'MEDIA_UPLOAD_BUSY' || error.code === 'TOO_MANY_REQUESTS'))
          || (error.status === 503 && error.code === 'SERVER_CLOSING'))) return error;
        throw error;
      }
    };
    const first = await write();
    guard();
    if (!(first instanceof PortableAgentNetClientError)) return first;
    await waitForChunkRetry(first.retryDelayMs ?? 200, signal);
    const second = await write();
    guard();
    if (second instanceof PortableAgentNetClientError) throw second;
    return second;
  }
  private async fetchDirectReadHeaders(
    target: DirectMediaRequest,
    range: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    options: { awaitFirstChunk?: boolean; callerSignal?: AbortSignal } = {},
  ): Promise<{ outcome: DirectReadHeaderOutcome; controller: AbortController }> {
    this.options.assertCurrent();
    const callerSignal = options.callerSignal ?? signal;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
    let keepAliveReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(target.url, {
          method: target.method,
          headers: { ...target.headers, range },
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (error) {
        controller.abort();
        if (callerSignal?.aborted) throw error;
        this.options.assertCurrent();
        return { outcome: { kind: 'unreachable' }, controller };
      }
      this.options.assertCurrent();
      if (response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        controller.abort();
        return { outcome: { kind: 'refused', response }, controller };
      }
      if (!response.ok && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        controller.abort();
        return { outcome: { kind: 'httpError', status: response.status }, controller };
      }
      if (!options.awaitFirstChunk || typeof response.body?.getReader !== 'function') {
        return { outcome: { kind: 'ok', response }, controller };
      }
      const reader = response.body.getReader();
      keepAliveReader = reader;
      let first: ReadableStreamReadResult<Uint8Array>;
      try {
        first = await readChunkWithSignal(reader, controller.signal);
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.abort();
        keepAliveReader = undefined;
        if (callerSignal?.aborted) throw error;
        this.options.assertCurrent();
        return { outcome: { kind: 'unreachable' }, controller };
      }
      keepAliveReader = undefined;
      if (first.done) {
        return {
          outcome: {
            kind: 'ok',
            response: new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers }),
          },
          controller,
        };
      }
      return {
        outcome: { kind: 'ok', response: prependFirstChunkResponse(response, first.value, reader, controller) },
        controller,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (keepAliveReader) void keepAliveReader.cancel().catch(() => undefined);
    }
  }
  private async consumeDirectRead<T>(
    response: Response,
    controller: AbortController,
    consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<{ value: T; bytes: number; elapsedMs: number }> {
    const startedAt = this.nowMs();
    const idleTimeoutMs = this.options.directReadBodyTimeoutMs ?? DIRECT_READ_BODY_IDLE_TIMEOUT_MS;
    let totalBytes = 0;
    let timer = setTimeout(() => controller.abort(), idleTimeoutMs);
    const onByteProgress = (bytes: number) => {
      if (controller.signal.aborted || !Number.isFinite(bytes) || bytes <= 0) return;
      totalBytes += bytes;
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), idleTimeoutMs);
    };
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort(); else signal?.addEventListener('abort', abort, { once: true });
    try {
      const value = await consume(response, onByteProgress);
      this.options.assertCurrent();
      const declaredLength = Number(response.headers.get('content-length') ?? '');
      const measuredBytes = totalBytes > 0 ? totalBytes : (Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : 0);
      return { value, bytes: measuredBytes, elapsedMs: Math.max(0, this.nowMs() - startedAt) };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      controller.abort();
    }
  }
  private hedgedDirectReadHeaders(
    primary: DirectMediaRequest,
    accelerate: DirectMediaRequest,
    range: string,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ outcome: DirectReadHeaderOutcome; controller?: AbortController; viaAccelerate: boolean }> {
    const hedgeDelayMs = this.options.directReadHedgeDelayMs ?? DIRECT_READ_HEDGE_DELAY_MS;
    return new Promise((resolve, reject) => {
      const primaryAbort = new AbortController();
      const accelerateAbort = new AbortController();
      let settled = false;
      let accelerateStarted = false;
      let primaryOutcome: DirectReadHeaderOutcome | undefined;
      let accelerateOutcome: DirectReadHeaderOutcome | undefined;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (hedgeTimer !== undefined) { clearTimeout(hedgeTimer); hedgeTimer = undefined; }
        signal?.removeEventListener('abort', onCallerAbort);
      };
      const finishResolve = (value: { outcome: DirectReadHeaderOutcome; controller?: AbortController; viaAccelerate: boolean }) => {
        if (settled) {
          if (value.outcome.kind === 'ok') void value.outcome.response.body?.cancel().catch(() => undefined);
          value.controller?.abort();
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        primaryAbort.abort();
        accelerateAbort.abort();
        reject(error);
      };
      const onCallerAbort = () => {
        primaryAbort.abort();
        accelerateAbort.abort();
        finishReject(signal?.reason ?? new Error('MEDIA_CANCELLED'));
      };
      if (signal?.aborted) { onCallerAbort(); return; }
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      const maybeFinishAfterBoth = () => {
        if (settled || !primaryOutcome || !accelerateStarted || !accelerateOutcome) return;
        if (primaryOutcome.kind === 'refused') { finishResolve({ outcome: primaryOutcome, viaAccelerate: false }); return; }
        if (primaryOutcome.kind === 'httpError' && !isRetryableDirectStatus(primaryOutcome.status)) {
          finishResolve({ outcome: primaryOutcome, viaAccelerate: false }); return;
        }
        if (primaryOutcome.kind === 'httpError') {
          finishResolve({ outcome: primaryOutcome, viaAccelerate: false }); return;
        }
        finishResolve({ outcome: { kind: 'unreachable' }, viaAccelerate: false });
      };
      const startAccelerate = () => {
        if (settled || accelerateStarted) return;
        accelerateStarted = true;
        if (hedgeTimer !== undefined) { clearTimeout(hedgeTimer); hedgeTimer = undefined; }
        void this.fetchDirectReadHeaders(accelerate, range, accelerateAbort.signal, timeoutMs, {
          awaitFirstChunk: true,
          callerSignal: signal,
        }).then(({ outcome, controller }) => {
          if (settled) {
            if (outcome.kind === 'ok') void outcome.response.body?.cancel().catch(() => undefined);
            controller.abort();
            return;
          }
          accelerateOutcome = outcome;
          if (outcome.kind === 'ok') {
            primaryAbort.abort();
            finishResolve({ outcome, controller, viaAccelerate: true });
            return;
          }
          maybeFinishAfterBoth();
        }, (error) => {
          if (signal?.aborted) finishReject(error);
          else { accelerateOutcome = { kind: 'unreachable' }; maybeFinishAfterBoth(); }
        });
      };
      hedgeTimer = setTimeout(startAccelerate, hedgeDelayMs);
      void this.fetchDirectReadHeaders(primary, range, primaryAbort.signal, timeoutMs, {
        awaitFirstChunk: true,
        callerSignal: signal,
      }).then(({ outcome, controller }) => {
        if (settled) {
          if (outcome.kind === 'ok') void outcome.response.body?.cancel().catch(() => undefined);
          controller.abort();
          return;
        }
        primaryOutcome = outcome;
        if (outcome.kind === 'ok') {
          accelerateAbort.abort();
          finishResolve({ outcome, controller, viaAccelerate: false });
          return;
        }
        if ((outcome.kind === 'refused' || (outcome.kind === 'httpError' && !isRetryableDirectStatus(outcome.status))) && !accelerateStarted) {
          finishResolve({ outcome, viaAccelerate: false });
          return;
        }
        if (!accelerateStarted) startAccelerate();
        else maybeFinishAfterBoth();
      }, (error) => {
        if (signal?.aborted) finishReject(error);
        else {
          primaryOutcome = { kind: 'unreachable' };
          if (!accelerateStarted) startAccelerate();
          else maybeFinishAfterBoth();
        }
      });
    });
  }
  async withMediaResponse<T>(id: string, range: string, consume: (response: Response, onByteProgress?: (bytes: number) => void) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.syncRouteGeneration();
    const refused = Symbol('refused');
    const headerTimeoutMs = this.options.directReadHeaderTimeoutMs ?? DIRECT_READ_HEADER_TIMEOUT_MS;
    const consumeTarget = async (target: DirectMediaRequest): Promise<{ value: T; bytes: number; elapsedMs: number } | typeof refused | typeof STORAGE_UNREACHABLE> => {
      const fetched = await this.fetchDirectReadHeaders(target, range, signal, headerTimeoutMs, { awaitFirstChunk: true, callerSignal: signal });
      if (fetched.outcome.kind === 'refused') return refused;
      if (fetched.outcome.kind === 'unreachable') return STORAGE_UNREACHABLE;
      if (fetched.outcome.kind === 'httpError') throw new PortableAgentNetClientError(fetched.outcome.status, 'MEDIA_STORAGE_READ_FAILED');
      return this.consumeDirectRead(fetched.outcome.response, fetched.controller, consume, signal);
    };
    const fromGrant = async (grant: DirectMediaGrant): Promise<T | typeof refused | typeof STORAGE_UNREACHABLE> => {
      if (!grant.accelerate) {
        const { outcome, controller } = await this.fetchDirectReadHeaders(grant.request, range, signal, headerTimeoutMs);
        if (outcome.kind === 'refused') return refused;
        if (outcome.kind === 'unreachable') return STORAGE_UNREACHABLE;
        if (outcome.kind === 'httpError') throw new PortableAgentNetClientError(outcome.status, 'MEDIA_STORAGE_READ_FAILED');
        this.mediaRoute.notePrimaryHealthy();
        return (await this.consumeDirectRead(outcome.response, controller, consume, signal)).value;
      }
      if (this.mediaRoute.prefersAccelerate(grant.preferAccelerate)) {
        const first = await this.fetchDirectReadHeaders(grant.accelerate, range, signal, headerTimeoutMs, { awaitFirstChunk: true, callerSignal: signal });
        if (first.outcome.kind === 'ok') {
          try {
            const consumed = await this.consumeDirectRead(first.outcome.response, first.controller, consume, signal);
            this.mediaRoute.noteAccelerateHealthy();
            return consumed.value;
          } catch (error) {
            if (signal?.aborted || isNonRetryableReadError(error)) throw error;
          }
        }
        this.mediaRoute.clearAccelerate();
        const fallback = await consumeTarget(grant.request);
        if (fallback === refused || fallback === STORAGE_UNREACHABLE) return fallback;
        this.mediaRoute.notePrimaryHealthy();
        return fallback.value;
      }
      const raced = await this.hedgedDirectReadHeaders(grant.request, grant.accelerate, range, signal, headerTimeoutMs);
      if (raced.outcome.kind === 'refused') return refused;
      if (raced.outcome.kind === 'unreachable') return STORAGE_UNREACHABLE;
      if (raced.outcome.kind === 'httpError') throw new PortableAgentNetClientError(raced.outcome.status, 'MEDIA_STORAGE_READ_FAILED');
      if (raced.viaAccelerate) {
        try {
          const consumed = await this.consumeDirectRead(raced.outcome.response, raced.controller!, consume, signal);
          this.mediaRoute.preferAccelerate();
          return consumed.value;
        } catch (error) {
          if (signal?.aborted || isNonRetryableReadError(error)) throw error;
          this.mediaRoute.clearAccelerate();
          const fallback = await consumeTarget(grant.request);
          if (fallback === refused || fallback === STORAGE_UNREACHABLE) return fallback;
          this.mediaRoute.notePrimaryHealthy();
          return fallback.value;
        }
      }
      try {
        const consumed = await this.consumeDirectRead(raced.outcome.response, raced.controller!, consume, signal);
        if (consumed.bytes > 0 && isSlowDirectUpload(consumed.bytes, consumed.elapsedMs)) {
          this.mediaRoute.notePrimarySlow();
        } else {
          this.mediaRoute.notePrimaryHealthy();
        }
        return consumed.value;
      } catch (error) {
        if (signal?.aborted || isNonRetryableReadError(error)) throw error;
        const retried = await consumeTarget(grant.accelerate);
        if (retried === refused || retried === STORAGE_UNREACHABLE) throw error;
        this.mediaRoute.preferAccelerate();
        return retried.value;
      }
    };
    const cached = this.directReachable() ? this.directReads.get(id) : undefined;
    if (cached && cached.until > this.nowMs()) {
      const result = await fromGrant(cached.grant);
      if (result !== refused && result !== STORAGE_UNREACHABLE) return result;
      if (result === STORAGE_UNREACHABLE) this.directUnreachable(); else this.directReads.delete(id);
    }
    const direct = this.directReachable();
    const granted = await this.mediaRequest<{ relayed: T } | { grant: DirectMediaGrant }>('GET', '/media/' + encodeURIComponent(id), async (response, onByteProgress) => {
      if (response.headers.get(MEDIA_TRANSFER_HEADER) !== MEDIA_TRANSFER_DIRECT) return { relayed: await consume(response, onByteProgress) as T };
      return { grant: this.directGrant(await response.json()) };
    }, undefined, range, signal, direct ? { [MEDIA_TRANSFER_HEADER]: MEDIA_TRANSFER_DIRECT } : {});
    if ('relayed' in granted) return granted.relayed;
    const minExpiry = granted.grant.accelerate
      ? Math.min(granted.grant.request.expiresAt, granted.grant.accelerate.expiresAt)
      : granted.grant.request.expiresAt;
    if (this.directReads.size >= 64) this.directReads.delete(this.directReads.keys().next().value!);
    this.directReads.set(id, { grant: granted.grant, until: Math.min(minExpiry - 30_000, this.nowMs() + 10 * 60_000) });
    const result = await fromGrant(granted.grant);
    if (result === STORAGE_UNREACHABLE) {
      this.directUnreachable(); return this.withMediaResponse(id, range, consume, signal);
    }
    if (result === refused) throw new PortableAgentNetClientError(403, 'MEDIA_STORAGE_READ_FAILED');
    return result;
  }
  async connect(options: UplinkOptions = {}): Promise<SocketUplink> {
    return this.connectWithClockRetry(options, false);
  }
  private async probeClockOffsetFromInfo(signedOffset: number): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await (this.options.fetch ?? fetch)(this.base + '/api/agent-net/info', {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
      this.options.assertCurrent();
      await response.body?.cancel().catch(() => undefined);
      return this.syncClockOffset(response, signedOffset);
    } catch {
      this.options.assertCurrent();
      return this.clockOffsets.hasDiverged(this.base, signedOffset);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  private async connectWithClockRetry(options: UplinkOptions, retriedClockSkew: boolean): Promise<SocketUplink> {
    const path = this.path('/ws'), signedOffset = this.clockOffsetMs(), header = await this.header('GET', path);
    this.options.assertCurrent();
    const url = this.base.replace(/^http/, 'ws') + path, askUdp = this.options.relayUdpEnabled?.() === true && udpCredentialsAllowed(url);
    const ws = this.options.createWebSocket(url, { authorization: header, ...(askUdp ? { [UDP_RELAY_HEADER]: UDP_RELAY_VERSION } : {}),
      ...(options.instance ? { [INSTANCE_HEADER]: options.instance } : {}) });
    ws.binaryType = 'arraybuffer';
    const timeoutMs = this.handshakeTimeoutStreak >= SLOW_HANDSHAKE_AFTER_TIMEOUTS
      ? SLOW_HANDSHAKE_TIMEOUT_MS
      : HANDSHAKE_TIMEOUT_MS;
    try {
      const uplink = await PortableUplink.open(ws, this, askUdp, timeoutMs);
      this.handshakeTimeoutStreak = 0;
      return uplink;
    } catch (error) {
      if (error instanceof Error && error.message === 'AGENT_NET_HANDSHAKE_TIMEOUT') {
        this.handshakeTimeoutStreak += 1;
      } else {
        this.handshakeTimeoutStreak = 0;
      }
      if (!retriedClockSkew && error instanceof Error && error.message === 'AGENT_NET_UPGRADE_401') {
        this.options.assertCurrent();
        let clockAdjusted = this.clockOffsets.hasDiverged(this.base, signedOffset);
        if (!clockAdjusted) {
          clockAdjusted = await this.probeClockOffsetFromInfo(signedOffset);
        }
        if (clockAdjusted) {
          this.options.assertCurrent();
          return this.connectWithClockRetry(options, true);
        }
      }
      throw error;
    }
  }
}

function bufferedBytes(ws: BinarySocket): number {
  return typeof ws.bufferedAmount === 'number' && Number.isFinite(ws.bufferedAmount) && ws.bufferedAmount > 0 ? ws.bufferedAmount : 0;
}

const RELAY_PROBE_TIMEOUT_MS = 15_000;
const RELAY_KEEPALIVE_INTERVAL_MS = 25_000;

class PortableUplink extends SocketEvents implements SocketUplink {
  readonly kind = 'agent-net';
  devices: DeviceView[] = [];
  delegations: Delegation[] = [];
  delegationRequests: DelegationRequest[] = [];
  notifications = false;
  reconnectRequested = false;
  relayRttMs: number | null = null;
  private supportsRelayProbe = false;
  private controllerProbe?: ControllerProbe;
  private earlyProbeTimer?: ReturnType<typeof setTimeout>;
  private activeProbe: { timer: ReturnType<typeof setTimeout>; expire(): void; deadline: number } | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastProbeAt = -Infinity;
  private lastInboundAt = -Infinity;
  private relayConnectMs: number | null = null;

  relayProbeAgeMs(): number | null {
    return this.activeProbe === null ? null : performance.now() - this.lastProbeAt;
  }
  probeRelay(controller?: ControllerProbe): void {
    const now = performance.now();
    if (!this.supportsRelayProbe || this.closed) return;
    if (this.activeProbe) {
      if (controller && !this.controllerProbe && this.lastInboundAt <= this.lastProbeAt) {
        this.watchControllerProbe(controller, now);
      }
      return;
    }
    if (now - this.lastProbeAt < RELAY_PROBE_TIMEOUT_MS) return;
    const timeoutMs = relayProbeTimeoutMs(RELAY_PROBE_TIMEOUT_MS, this.relayRttMs, this.relayConnectMs);
    this.lastProbeAt = now;
    const expire = () => {
      if (this.activeProbe?.expire !== expire) return;
      if (performance.now() - now > 2 * timeoutMs) { this.clearProbe(); return; }
      const watching = this.controllerProbe;
      this.controllerProbe = undefined;
      this.clearProbe();
      watching?.onResult('timeout');
      this.close();
      this.emitClose(1006);
    };
    const timer = setTimeout(expire, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    this.activeProbe = { timer, expire, deadline: now + timeoutMs };
    try { this.ws.send('{"type":"relay-probe"}'); } catch { this.close(); this.emitClose(1006); return; }
    if (controller) this.watchControllerProbe(controller, now);
  }
  private watchControllerProbe(controller: ControllerProbe, now: number): void {
    const probe = this.activeProbe;
    if (!probe) return;
    this.controllerProbe = controller;
    const earlyMs = relayProbeTimeoutMs(Math.max(3000, 4 * (controller.rttMs ?? 0)), this.relayRttMs, this.relayConnectMs);
    if (now + earlyMs < probe.deadline) {
      this.earlyProbeTimer = setTimeout(() => {
        if (this.activeProbe === probe && performance.now() - now <= 2 * earlyMs && controller.allowRecovery()) probe.expire();
      }, earlyMs);
      (this.earlyProbeTimer as { unref?: () => void }).unref?.();
    }
    controller.onResult('started');
  }
  private clearProbe(answered = false): void {
    clearTimeout(this.earlyProbeTimer);
    this.earlyProbeTimer = undefined;
    const controller = this.controllerProbe;
    this.controllerProbe = undefined;
    if (controller && !answered) this.lastProbeAt = -Infinity;
    controller?.onResult(answered ? 'answered' : 'kept');
    if (this.activeProbe !== null) clearTimeout(this.activeProbe.timer);
    this.activeProbe = null;
  }
  private startKeepalive(): void {
    if (this.keepaliveTimer !== null || this.closed || !this.supportsRelayProbe) return;
    this.keepaliveTimer = setInterval(() => {
      if (this.closed) { this.clearKeepalive(); return; }
      if (this.activeProbe !== null) return;
      if (performance.now() - this.lastInboundAt < RELAY_KEEPALIVE_INTERVAL_MS) return;
      this.probeRelay();
    }, RELAY_KEEPALIVE_INTERVAL_MS);
    (this.keepaliveTimer as { unref?: () => void }).unref?.();
  }
  private clearKeepalive(): void {
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }
  udp: { session: Uint8Array; key: Uint8Array; probe?: boolean } | null = null;
  private receiver: ((deviceId: string, data: Uint8Array) => void) | null = null;
  private pending: [string, Uint8Array][] = [];
  private pendingBytes = 0;
  private datagramGuard?: (deviceId: string) => boolean;
  setDatagramGuard(guard: (deviceId: string) => boolean): void { this.datagramGuard = guard; }
  private queues = new Map<string, Uint8Array[]>();
  private queuedBytes = 0;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private stallSince: number | null = null;
  private deadTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closeEmitted = false;
  private constructor(private ws: BinarySocket) { super(); }
  private emitClose(code: number): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit('close', code);
  }
  private clearStall(): void {
    this.stallSince = null;
    if (this.deadTimer) { clearTimeout(this.deadTimer); this.deadTimer = null; }
  }
  private armDeadCheck(): void {
    if (this.deadTimer || this.closed) return;
    this.deadTimer = setTimeout(() => {
      this.deadTimer = null;
      if (this.closed || this.stallSince === null) return;
      if (bufferedBytes(this.ws) === 0) { this.stallSince = null; return; }
      const elapsed = performance.now() - this.stallSince;
      if (elapsed >= RELAY_SEND_DEAD_MS) {
        this.close();
        this.emitClose(1006);
        return;
      }
      this.armDeadCheck();
    }, Math.max(50, RELAY_SEND_DEAD_MS - (this.stallSince === null ? 0 : performance.now() - this.stallSince)));
  }
  static open(ws: BinarySocket, client: PortableAgentNetClient, askUdp = false, handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<PortableUplink> {
    const uplink = new PortableUplink(ws);
    const openedAt = performance.now();
    return new Promise((resolve, reject) => {
      let established = false, receivedHello = false;
      const timer = setTimeout(() => fail(new Error('AGENT_NET_HANDSHAKE_TIMEOUT')), handshakeTimeoutMs);
      const fail = (error: Error) => {
        clearTimeout(timer);
        if (!established) reject(error);
        uplink.close();
        if (established) queueMicrotask(() => uplink.emitClose(1006));
      };
      let chain = Promise.resolve(), waiting = 0;
      ws.onerror = event => {
        const status = typeof event.message === 'string' ? /\b(401|403)\b/.exec(event.message)?.[1] : undefined;
        fail(new Error(status ? 'AGENT_NET_UPGRADE_' + status : 'AGENT_NET_SOCKET_ERROR'));
      };
      ws.onclose = event => {
        clearTimeout(timer); if (!established) reject(new Error('AGENT_NET_CLOSED_' + event.code));
        uplink.clearProbe();
        uplink.clearKeepalive();
        uplink.closed = true;
        uplink.clearStall();
        if (established) uplink.emitClose(event.code);
      };
      ws.onmessage = event => {
        if (uplink.closed) return;
        if (bufferedBytes(ws) === 0) uplink.clearStall();
        if (++waiting > 512) { fail(new Error('AGENT_NET_RECEIVE_BACKPRESSURE')); return; }
        const receive = async () => {
          if (uplink.closed) return;
          client.options.assertCurrent();
          if (typeof event.data === 'string') {
            if (utf8(event.data).length > MAX_CONTROL_BYTES) throw new Error('INVALID_CONTROL');
            const message = JSON.parse(event.data) as { type: string; deviceId: string; protocolVersion?: number; notifications?: boolean; relayProbe?: boolean; devices: DeviceView[]; delegations: Delegation[]; delegationRequests?: DelegationRequest[] };
            if (message.type === 'relay-pong' && receivedHello && uplink.supportsRelayProbe) {
              const now = performance.now();
              uplink.lastInboundAt = now;
              if (uplink.activeProbe !== null) {
                uplink.relayRttMs = Math.max(0, Math.round(now - uplink.lastProbeAt));
              }
              uplink.clearProbe(true);
              return;
            }
            if (message.type === RECONNECT_NOTICE && receivedHello) {
              uplink.lastInboundAt = performance.now();
              uplink.reconnectRequested = true;
              uplink.emit('reconnect');
              return;
            }
            const requests = message.delegationRequests ?? [];
            if (!['hello', 'directory'].includes(message.type) || !Array.isArray(message.devices) || !Array.isArray(message.delegations)
              || !Array.isArray(requests) || !client.trustedDirectory(message.devices, message.delegations, requests)) throw new Error('UNTRUSTED_DIRECTORY');
            uplink.devices = message.devices;
            uplink.delegations = message.delegations;
            uplink.delegationRequests = requests;
            if (message.type === 'hello') {
              if (receivedHello || message.protocolVersion !== 2
                || message.deviceId !== (client.delegation ? 'guest:' + client.delegation.id : client.identity.deviceId)) throw new Error('INVALID_HELLO');
              uplink.supportsRelayProbe = !client.delegation && message.relayProbe === true;
              uplink.notifications = message.notifications === true;
              uplink.udp = askUdp ? udpCredentials((message as { udp?: unknown }).udp) : null;
              uplink.lastInboundAt = performance.now();
              uplink.relayConnectMs = uplink.lastInboundAt - openedAt;
              if (uplink.supportsRelayProbe) uplink.startKeepalive();
              receivedHello = true; established = true; clearTimeout(timer); resolve(uplink);
            } else {
              if (!receivedHello) throw new Error('INVALID_HELLO');
              uplink.lastInboundAt = performance.now();
              if (uplink.controllerProbe) uplink.clearProbe();
              uplink.emit('directory');
            }
            return;
          }
          if (!receivedHello) throw new Error('INVALID_HELLO');
          let bytes: Uint8Array;
          if (event.data instanceof ArrayBuffer) bytes = new Uint8Array(event.data);
          else if (ArrayBuffer.isView(event.data)) bytes = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
          else throw new Error('INVALID_DATAGRAM_FRAME');
          const frame = decodeDatagrams(bytes);
          if (!frame) throw new Error('INVALID_DATAGRAM_FRAME');
          uplink.lastInboundAt = performance.now();
          if (uplink.controllerProbe) uplink.clearProbe();
          for (const packet of frame.datagrams) {
            if (uplink.receiver) uplink.receiver(frame.deviceId, packet);
            else {
              if (uplink.pending.length >= 512 || uplink.pendingBytes + packet.length > 1024 * 1024) throw new Error('AGENT_NET_RECEIVE_BACKPRESSURE');
              uplink.pending.push([frame.deviceId, packet.slice()]); uplink.pendingBytes += packet.length;
            }
          }
        };
        chain = chain.then(receive).catch(error => fail(error instanceof Error ? error : new Error('INVALID_CONTROL')))
          .finally(() => { waiting--; });
      };
    });
  }
  onDatagram(receiver: (deviceId: string, bytes: Uint8Array) => void): void {
    this.receiver = receiver;
    for (const [id, data] of this.pending) receiver(id, data);
    this.pending = []; this.pendingBytes = 0;
  }
  send(deviceId: string, data: Uint8Array): void {
    if (this.closed || this.ws.readyState !== 1 || !data.length || data.length > 65_000
      || this.queuedBytes + data.length > 1024 * 1024 || this.queues.size >= 256) return;
    const packets = this.queues.get(deviceId) ?? [];
    packets.push(data.slice()); this.queues.set(deviceId, packets); this.queuedBytes += data.length;
    if (this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      const queues = this.queues; this.queues = new Map(); this.queuedBytes = 0;
      for (const [id, packets] of queues) {
        let batch: Uint8Array[] = [], size = 2 + id.length;
        const flush = () => {
          if (batch.length && !this.closed && this.ws.readyState === 1 && this.datagramGuard?.(id) !== false) {
            const bufferedBefore = bufferedBytes(this.ws);
            if (bufferedBefore === 0) this.clearStall();
            else if (this.stallSince === null) { this.stallSince = performance.now(); this.armDeadCheck(); }
            else if (performance.now() - this.stallSince >= RELAY_SEND_DEAD_MS) {
              this.close();
              this.emitClose(1006);
              return;
            }
            const stalled = this.stallSince !== null && performance.now() - this.stallSince >= RELAY_QUEUE_STALL_MS;
            if (!stalled && bufferedBefore <= 1024 * 1024) {
              try {
                this.ws.send(encodeDatagrams(id, batch));
                if (bufferedBytes(this.ws) > 0 && this.stallSince === null) {
                  this.stallSince = performance.now();
                  this.armDeadCheck();
                }
              } catch { }
            }
          }
          batch = []; size = 2 + id.length;
        };
        for (const packet of packets) {
          if (size + 2 + packet.length > MAX_FRAME_BYTES) flush();
          batch.push(packet); size += packet.length + 2;
        }
        flush();
      }
    }, 0);
  }
  presence(remoteControlEnabled: boolean, capabilities: readonly string[], metadata: import('@cindy/agent-net-protocol').DeviceMetadata = {}): void {
    if (!this.closed && this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: 'presence', remoteControlEnabled, capabilities,
      platform: metadata.platform, app: metadata.app, appVersion: metadata.appVersion, busy: metadata.busy, deviceName: metadata.deviceName,
      ...(typeof metadata.remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled: metadata.remoteDesktopEnabled } : {}) }));
  }
  close(): void {
    this.clearProbe();
    this.clearKeepalive();
    if (this.closed) return;
    this.closed = true;
    this.clearStall();
    if (this.scheduled) clearTimeout(this.scheduled); this.scheduled = null;
    this.pending = []; this.pendingBytes = 0; this.queues.clear(); this.queuedBytes = 0;
    this.ws.close();
  }
}
