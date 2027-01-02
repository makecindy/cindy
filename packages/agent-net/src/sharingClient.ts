import { AgentNetClockOffsetStore, MAX_CONTROL_BYTES, extractDateHeader, requestPayload, sharedAgentNetClockOffsets, sharingIdentityPayload, stripTrailingSlashes } from '@cindy/agent-net-protocol';
import { concatBytes, decodeUtf8, fromBase64Url, toBase64Url, utf8 } from './portableBytes.js';
import type { AgentNetSigner } from './portableClient.js';

export interface SharingRequestOptions { method: string; body?: unknown; isCurrent?(): boolean; signal?: AbortSignal; applicant?: AgentNetSigner;
  observeResponse?(value: unknown): void; }
export interface SharingClientOptions {
  base: string;
  networkId: string;
  rootPublicKey: string;
  signer: AgentNetSigner;
  assertCurrent(): void;
  hash(bytes: Uint8Array): Uint8Array;
  getIdentityCard(nonce: string): Promise<{ card: string; expiresAt: string }>;
  memberAuthorization?(method: string, path: string, bytes: string): string | Promise<string>;
  fetch?: typeof fetch;
  clockOffsets?: AgentNetClockOffsetStore;
  ownerPinnedHttp?: boolean;
  privateSharing?: boolean;
}
export class AgentNetSharingError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: number) { super(code); }
}

type SharingResponseKind = 'directory' | 'request';

async function readBoundedSharingText(response: Response, kind: SharingResponseKind, afterChunk: () => void = () => {}): Promise<string> {
  const length = response.headers.get('content-length');
  if (length && /^\d+$/.test(length) && Number(length) > MAX_CONTROL_BYTES) throw new Error('SHARING_RESPONSE_TOO_LARGE');
  const readFailed = (cause: unknown): never => {
    if (kind === 'directory' && response.status === 200) throw new Error('INVALID_SHARING_RESPONSE', { cause });
    throw cause;
  };
  let text: string;
  if (response.body?.getReader) {
    const reader = response.body.getReader(), parts: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const next = await reader.read().catch(readFailed); afterChunk();
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_CONTROL_BYTES) { await reader.cancel(); throw new Error('SHARING_RESPONSE_TOO_LARGE'); }
        parts.push(next.value);
      }
      text = decodeUtf8(concatBytes(parts));
    } finally { reader.releaseLock(); }
  } else text = await response.text().catch(readFailed);
  if (utf8(text).length > MAX_CONTROL_BYTES) throw new Error('SHARING_RESPONSE_TOO_LARGE');
  return text;
}
function withResponseContext(error: unknown, response: Response): unknown {
  if (!(error instanceof Error) || response.ok) return error;
  const responseRetryAt = response.status >= 500 ? sharingRetryDeadline(response.headers) : undefined;
  return Object.assign(error, { responseStatus: response.status, ...(responseRetryAt !== undefined ? { responseRetryAt } : {}) });
}
export async function readSharingJson(response: Response, kind: SharingResponseKind, afterChunk?: () => void): Promise<unknown> {
  let text: string;
  try { text = await readBoundedSharingText(response, kind, afterChunk); }
  catch (error) {
    if (kind === 'directory' && (response.status === 401 || response.status === 403)) return undefined;
    throw withResponseContext(error, response);
  }
  try { return JSON.parse(text); } catch {
    if (response.ok || (kind === 'request' && response.status !== 429)) throw withResponseContext(new Error('INVALID_SHARING_RESPONSE'), response);
    return undefined;
  }
}
export function sharingCardLifetimeMs(card: string): number | undefined {
  const parts = card.split('.');
  if (parts.length !== 3) return;
  let claims: { iat?: unknown; exp?: unknown } | null;
  try { claims = JSON.parse(decodeUtf8(fromBase64Url(parts[1]))); } catch { return; }
  const { iat, exp } = claims ?? {};
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)
    || exp <= iat || exp - iat > 300) return;
  return (exp - iat) * 1000;
}
export function sharingRetryDeadline(headers: Headers): number | undefined {
  const value = headers.get('retry-after')?.trim();
  if (!value) return;
  const now = Date.now();
  const serverTime = Date.parse(headers.get('date') ?? '');
  const delay = /^\d+$/.test(value) ? Number(value) * 1000
    : Date.parse(value) - (Number.isFinite(serverTime) ? serverTime : now);
  if (Number.isFinite(delay) && delay >= 0) return now + delay;
}
export class AgentNetSharingClient {
  readonly base: string;
  private readonly clockOffsets: AgentNetClockOffsetStore;
  private closed = false;
  private cached: { card: string; expiresAt: number } | null = null;
  private cardRequest: Promise<string> | null = null;
  private requests = new Set<AbortController>();
  private receipts = new Set<AbortController>();
  constructor(readonly options: SharingClientOptions) {
    const url = new URL(options.base);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:'
      && (options.ownerPinnedHttp || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))) throw new Error('SECURE_AGENT_NET_URL_REQUIRED');
    this.base = stripTrailingSlashes(options.base);
    this.clockOffsets = options.clockOffsets ?? sharedAgentNetClockOffsets;
  }
  private current(check?: () => boolean) {
    if (this.closed || check?.() === false) throw new Error('AGENT_NET_OWNER_CHANGED');
    this.options.assertCurrent();
  }
  private card(): Promise<string> {
    this.current();
    if (this.cached && this.cached.expiresAt - Date.now() > 30_000) return Promise.resolve(this.cached.card);
    if (this.cardRequest) return this.cardRequest;
    const { networkId, rootPublicKey, signer } = this.options;
    const bytes = this.options.hash(utf8(sharingIdentityPayload(networkId, rootPublicKey, signer.identity.deviceId, signer.identity.signingKey)));
    const nonce = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
    const requestedAt = Date.now();
    this.cardRequest = this.options.getIdentityCard(nonce).then(value => {
      this.current();
      const lifetime = typeof value.card === 'string' && value.card.length <= 8192 ? sharingCardLifetimeMs(value.card) : undefined;
      if (lifetime === undefined) throw new Error('INVALID_AGENT_NET_IDENTITY_CARD');
      this.cached = { card: value.card, expiresAt: requestedAt + lifetime }; return value.card;
    }).finally(() => { this.cardRequest = null; });
    return this.cardRequest;
  }
  async request<T = unknown>(resource: string, options: SharingRequestOptions): Promise<T> {
    return this.requestWithClockRetry<T>(resource, options, false);
  }
  private async requestWithClockRetry<T = unknown>(resource: string, options: SharingRequestOptions, retriedClockSkew: boolean, deadlineAt?: number): Promise<T> {
    this.current(options.isCurrent);
    const resourcePath = /^\/api\/device-link\/(shared-tasks|provider-shares|device-shares)(\/|$)/.test(resource)
      ? resource.replace('/api/device-link/', '/api/agent-net/sharing/')
      : /^\/api\/agent-net\/sharing\/transport(?:\/status)?$/.test(resource) ? resource : '';
    const path = this.options.privateSharing ? resourcePath.replace('/api/agent-net/sharing/', '/api/agent-net/private-sharing/') : resourcePath;
    if (!path || path.includes('?') || path.includes('#') || new URL(this.base + path).pathname !== path
      || !['GET', 'POST'].includes(options.method)) throw new Error('INVALID_AGENT_NET_SHARING_RESOURCE');
    const body = options.body === undefined ? '' : JSON.stringify(options.body);
    if (utf8(body).length > 16_384) throw new Error('SHARING_REQUEST_TOO_LARGE');
    const card = this.options.privateSharing ? undefined : await this.card(); this.current(options.isCurrent);
    const { signer } = this.options;
    const entropy = await signer.random(); this.current(options.isCurrent);
    const signedOffset = this.clockOffsets.offsetMs(this.base);
    const proof = { at: Date.now() + signedOffset, nonce: entropy.slice(0, 24) };
    if (!/^[A-Za-z0-9_-]{24}$/.test(proof.nonce)) throw new Error('INVALID_NATIVE_RANDOM');
    const signature = await signer.sign(requestPayload(options.method, this.options.privateSharing
      ? JSON.stringify(['private-sharing/1', this.options.networkId, this.options.rootPublicKey, path]) : path, toBase64Url(this.options.hash(utf8(body))), proof));
    this.current(options.isCurrent);
    const authorization = (this.options.privateSharing ? 'AgentNetPrivate ' : 'AgentNetIdentity ') + toBase64Url(utf8(JSON.stringify({ networkId: this.options.networkId,
      ...(this.options.privateSharing ? {} : { deviceId: signer.identity.deviceId, card }),
      signingKey: signer.identity.signingKey, proof: { ...proof, signature } })));
    const member = await this.options.memberAuthorization?.(options.method, path, body); this.current(options.isCurrent);
    let applicant: string | undefined;
    if (options.applicant) {
      const signer = options.applicant;
      if (signer.identity.deviceId !== (this.options.privateSharing ? 'guest:' + this.options.signer.identity.signingKey : this.options.signer.identity.deviceId)) throw new Error('APPLICANT_DEVICE_MISMATCH');
      const entropy = await signer.random(); this.current(options.isCurrent);
      const proof = { at: Date.now() + signedOffset, nonce: entropy.slice(0, 24) };
      if (!/^[A-Za-z0-9_-]{24}$/.test(proof.nonce)) throw new Error('INVALID_NATIVE_RANDOM');
      const signature = await signer.sign(requestPayload(options.method, path, toBase64Url(this.options.hash(utf8(body))), proof));
      this.current(options.isCurrent); applicant = toBase64Url(utf8(JSON.stringify({ ...proof, signature })));
    }
    const activeDeadline = deadlineAt ?? performance.now() + 15_000;
    const remainingMs = activeDeadline - performance.now();
    const controller = new AbortController();
    const timer = remainingMs > 0 ? setTimeout(() => controller.abort(), remainingMs) : null;
    if (remainingMs <= 0) controller.abort();
    const abort = () => controller.abort();
    if (options.signal?.aborted) controller.abort(); else options.signal?.addEventListener('abort', abort, { once: true });
    this.requests.add(controller);
    if (options.observeResponse) this.receipts.add(controller);
    let shouldRetryClockSkew = false;
    try {
      const response = await (this.options.fetch ?? fetch)(this.base + path, { method: options.method,
        headers: { authorization, ...(member ? { 'x-agent-net-authorization': member } : {}),
          ...(applicant ? { 'x-agent-net-applicant': applicant } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}), redirect: 'error', signal: controller.signal });
      if (!options.observeResponse) this.current(options.isCurrent);
      const clockAdjusted = response.redirected
        ? this.clockOffsets.hasDiverged(this.base, signedOffset)
        : this.clockOffsets.syncFromDateHeader(this.base, extractDateHeader(response.headers), signedOffset);
      const providerList = options.method === 'GET'
        && (resource === '/api/device-link/provider-shares' || resource === '/api/device-link/provider-shares/received');
      const value = await readSharingJson(response, providerList ? 'directory' : 'request', () => {
        if (!options.observeResponse) this.current(options.isCurrent);
      });
      if (!response.ok) {
        this.current(options.isCurrent);
        const code = (value as { error?: { code?: unknown } } | null)?.error?.code;
        const errorCode = typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : 'AGENT_NET_SHARING_FAILED';
        const retryableAuthCode = (response.status === 401
            && (errorCode === 'ACCOUNT_AUTH_INVALID' || errorCode === 'PRIVATE_IDENTITY_INVALID' || errorCode === 'PROOF_INVALID'))
          || (response.status === 403 && Boolean(options.applicant)
            && (errorCode === 'PERMISSION_DENIED' || errorCode === 'FORBIDDEN'));
        if (!retriedClockSkew && clockAdjusted && activeDeadline - performance.now() > 0 && retryableAuthCode) {
          shouldRetryClockSkew = true;
        } else {
          if (response.status === 401) this.cached = null;
          throw withResponseContext(new AgentNetSharingError(response.status, errorCode,
            response.status === 429 ? sharingRetryDeadline(response.headers) : undefined), response);
        }
      } else {
        options.observeResponse?.(value);
        this.current(options.isCurrent);
        return value as T;
      }
    } finally { if (timer) clearTimeout(timer); controller.abort(); options.signal?.removeEventListener('abort', abort); this.requests.delete(controller); this.receipts.delete(controller); }
    if (shouldRetryClockSkew) {
      this.current(options.isCurrent);
      return this.requestWithClockRetry<T>(resource, options, true, activeDeadline);
    }
    throw new AgentNetSharingError(401, 'AGENT_NET_SHARING_FAILED');
  }
  close() { this.closed = true; this.cached = null;
    for (const request of this.requests) if (!this.receipts.has(request)) request.abort();
  }
}
