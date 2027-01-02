import { EventEmitter } from 'node:events';
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import WebSocket from 'ws';
import {
  API, MAX_FRAME_BYTES, MAX_CONTROL_BYTES, MAX_MEDIA_BINARY_CHUNK_BYTES, decodeDatagrams, encodeDatagrams, enrollmentPayload, transportModePayload,
  guestRequestPath, delegationVisibleTo, delegationPrincipalMatches, delegationPayload, stripTrailingSlashes,
  INSTANCE_HEADER, RECONNECT_NOTICE, MEDIA_TRANSFER_DIRECT, MEDIA_TRANSFER_HEADER,
  DIRECT_READ_HEDGE_DELAY_MS, DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS, DIRECT_UPLOAD_FALLBACK_TIMEOUT_MS, DIRECT_UPLOAD_PROBE_CHUNK_BYTES, DIRECT_UPLOAD_PROBE_THRESHOLD_BYTES,
  DirectMediaRouteState, directUploadPrimaryCutoffMs, isSlowDirectUpload, parseDirectMediaGrant, type DirectMediaGrant, type DirectMediaRequest,
  AgentNetClockOffsetStore, agentNetProofNow, extractDateHeader, sharedAgentNetClockOffsets,
  type Delegation, type DeviceCertificate, type DeviceView, type JoinRequest, type EnrollmentRequest, type TransportModeProof,
} from '@cindy/agent-net-protocol';
import { createDelegation, createRequestProof, sha256, signature, verifySignature, verifyCertificate, verifyDelegation, type Identity, type TenantJoinRequest } from './identity.js';
import { delegationRequestPolicyValid, type DelegationRequest } from '@cindy/agent-net-protocol';
import { UDP_RELAY_HEADER, UDP_RELAY_KEY_BYTES, UDP_RELAY_SESSION_BYTES, UDP_RELAY_VERSION, type UdpRelayCredentials } from './udpRelay.js';
export { generateIdentity, publicBytes, issueCertificate, createJoinRequest, approveJoin, createDelegation,
  createTenantJoinRequest, verifyTenantJoinRequest, verifyTenantPairingProof, tenantVerifyCode } from './identity.js';
export type { Identity, TenantJoinRequest } from './identity.js';
export { createPrivateNetwork } from './bootstrap.js';
export { uploadEncryptedMedia, openEncryptedMedia } from './media.js';
export { sealNotification } from './notification.js';
export { UDP_RELAY_HEADER, UDP_RELAY_REGISTER_ACK, UDP_RELAY_DOWN, UDP_RELAY_PROBE, UDP_RELAY_PROBE_ACK, UDP_RELAY_PROBE_BYTES, UDP_RELAY_PROBE_FEATURE,
  UDP_RELAY_UP_OVERHEAD, encodeUdpProbe, encodeUdpRegister, encodeUdpUp, isUdpRelayPacket, udpRelayPeerHash,
  verifyUdpDown, verifyUdpProbeAck, verifyUdpRegisterAck, type UdpRelayCredentials } from './udpRelay.js';
export function udpCredentialsAllowed(wsUrl: string): boolean {
  const url = new URL(wsUrl);
  return url.protocol === 'wss:' || (url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
}
const MAX_ACCEPTED_DELEGATION_REQUESTS = 512;

export class AgentNetClientError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: number) { super(code); }
}
function retryDeadline(headers?: Headers): number | undefined {
  const value = headers?.get?.('retry-after')?.trim();
  if (!value) return;
  const now = Date.now();
  const serverTime = Date.parse(headers?.get?.('date') ?? '');
  const delay = /^\d+$/.test(value) ? Number(value) * 1000
    : Date.parse(value) - (Number.isFinite(serverTime) ? serverTime : now);
  if (Number.isFinite(delay) && delay >= 0) return now + delay;
}
function unrefTimer(timer: number | { unref(): void }): void {
  if (typeof timer !== 'number') timer.unref();
}
const GRACEFUL_CLOSE_TIMEOUT_MS = 1_500;
function closeWebSocketGracefully(ws: WebSocket, onFailure: (error: unknown) => void, code = 1000, reason = 'client_close', timeoutMs = GRACEFUL_CLOSE_TIMEOUT_MS): void {
  if (ws.readyState === WebSocket.OPEN && typeof ws.close === 'function') {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off?.('close', finish);
      ws.off?.('error', finish);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      finish();
      try { ws.terminate(); } catch (error) { onFailure(error); }
    }, timeoutMs);
    unrefTimer(timer);
    ws.once?.('close', finish);
    ws.once?.('error', finish);
    try {
      ws.close(code, reason);
      return;
    } catch (error) {
      onFailure(error);
      finish();
    }
  }
  try { ws.terminate(); } catch (error) { onFailure(error); throw error; }
}
export interface AgentNetClientTransport {
  ownerPinnedHttp?: boolean;
  fetch?: typeof globalThis.fetch;
  createWebSocket?: (url: string, options: WebSocket.ClientOptions) => WebSocket | Promise<WebSocket>;
  mediaRoute?: DirectMediaRouteState;
  clockOffsets?: AgentNetClockOffsetStore;
  directReadTimeoutMs?: number;
  directReadHedgeDelayMs?: number;
  directUploadTimeoutMs?: number;
  directUploadPrimaryCutoffMs?: (bytes: number) => number;
  now?: () => number;
}
export function createEnrollmentRequest(identity: Identity, name: string): EnrollmentRequest {
  if (!name.trim() || name.length > 64) throw new Error('INVALID_DEVICE_NAME');
  const request = { deviceId: identity.deviceId, signingKey: identity.signingKey, transportKey: identity.transportKey, name };
  return { ...request, signature: signature(identity.signingPrivateKey, enrollmentPayload(request)) };
}
export function acceptEnrollment(identity: Identity, response: unknown, subject: string, pinnedRoot?: string): { rootPublicKey: string; certificate: DeviceCertificate } {
  const value = response as { rootPublicKey?: unknown; certificate?: unknown } | null;
  if (!value || typeof value.rootPublicKey !== 'string' || (pinnedRoot && value.rootPublicKey !== pinnedRoot)
    || !verifyCertificate(value.rootPublicKey, value.certificate)) throw new Error('UNTRUSTED_ENROLLMENT');
  const certificate = value.certificate;
  if (!certificate.networkId.startsWith('account:') || certificate.subject !== subject || certificate.deviceId !== identity.deviceId
    || certificate.signingKey !== identity.signingKey || certificate.transportKey !== identity.transportKey) throw new Error('ENROLLMENT_IDENTITY_MISMATCH');
  return { rootPublicKey: value.rootPublicKey, certificate };
}
export interface DeviceSigningSource { identity: Pick<Identity, 'deviceId' | 'signingPrivateKey'>; base: string }
export function createDeviceSigner(current: () => DeviceSigningSource | null) {
  return {
    key() {
      const source = current();
      return source && {
        deviceId: source.identity.deviceId,
        now: () => agentNetProofNow(source.base),
        sign: (text: string) => signature(source.identity.signingPrivateKey, text),
      };
    },
    digest: (body: string) => sha256(body),
  };
}
export interface ExportedDeviceSigningKey { deviceId: string; signingPrivateKey: string; baseUrl: string }
export function exportDeviceSigningKey(current: () => DeviceSigningSource | null): { deviceSigningKey?: ExportedDeviceSigningKey } {
  try {
    const source = current();
    return source ? { deviceSigningKey: { deviceId: source.identity.deviceId, baseUrl: source.base,
      signingPrivateKey: String(source.identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })) } } : {};
  } catch { return {}; }
}
export function createTransportModeProof(identity: Identity, to: string, requestId: string, enabled: boolean): TransportModeProof {
  const plain = { v: 2 as const, deviceId: identity.deviceId, to, requestId, enabled, at: Date.now() };
  return { ...plain, signature: signature(identity.signingPrivateKey, transportModePayload(plain)) };
}
export function verifyTransportModeProof(certificate: DeviceCertificate, to: string, requestId: string, value: unknown, receivedAt = Date.now()): value is TransportModeProof {
  if (!value || typeof value !== 'object') return false;
  const p = value as TransportModeProof;
  return Object.keys(p).length === 7 && p.v === 2 && p.deviceId === certificate.deviceId && p.to === to && p.requestId === requestId
    && typeof p.enabled === 'boolean' && Number.isSafeInteger(p.at) && Math.abs(p.at - receivedAt) <= 90_000
    && typeof p.signature === 'string' && verifySignature(certificate.signingKey, transportModePayload(p), p.signature);
}
function checkBase(base: string, transport: AgentNetClientTransport = {}): string {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && (transport.ownerPinnedHttp || ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))))) throw new Error('SECURE_AGENT_NET_URL_REQUIRED');
  return stripTrailingSlashes(base);
}
export function authorization(identity: Identity, certificate: DeviceCertificate, method: string, path: string, body: string | Uint8Array = '', now = Date.now()): string {
  return 'AgentNet ' + Buffer.from(JSON.stringify({ certificate, proof: createRequestProof(identity, method, path, body, now) })).toString('base64url');
}
export function guestAuthorization(identity: Identity, delegation: Delegation, method: string, path: string, body: string | Uint8Array = '', now = Date.now()): string {
  return 'AgentNetGuest ' + Buffer.from(JSON.stringify({ networkId: delegation.networkId, delegationId: delegation.id,
    proof: createRequestProof(identity, method, guestRequestPath(path, delegation.networkId, delegation.id), body, now) })).toString('base64url');
}
async function responseBody(response: Response): Promise<unknown> {
  const result = await response.json() as { error?: { code?: string } };
  if (!response.ok) throw new AgentNetClientError(response.status, result.error?.code ?? 'AGENT_NET_REQUEST_FAILED');
  return result;
}
export async function submitJoin(base: string, request: JoinRequest, transport: AgentNetClientTransport = {}): Promise<{ requestId: string; pollToken: string }> {
  return responseBody(await (transport.fetch ?? fetch)(checkBase(base, transport) + API + '/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(10_000) })) as Promise<{ requestId: string; pollToken: string }>;
}
export async function pollJoin(base: string, rootPublicKey: string, networkId: string, requestId: string, pollToken: string, transport: AgentNetClientTransport = {}): Promise<{ status: string; certificate?: DeviceCertificate }> {
  const result = await responseBody(await (transport.fetch ?? fetch)(checkBase(base, transport) + API + '/join/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ networkId, requestId, pollToken }), redirect: 'error', signal: AbortSignal.timeout(10_000) })) as { status: string; certificate?: DeviceCertificate; rootPublicKey?: string };
  if (result.status === 'approved' && (result.rootPublicKey !== rootPublicKey || !verifyCertificate(rootPublicKey, result.certificate) || result.certificate.networkId !== networkId)) throw new Error('UNTRUSTED_NETWORK_CERTIFICATE');
  return result;
}
export async function submitTenantJoin(base: string, request: TenantJoinRequest, transport: AgentNetClientTransport = {}): Promise<{ requestId: string; pollToken: string }> {
  return responseBody(await (transport.fetch ?? fetch)(checkBase(base, transport) + API + '/tenant-join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.timeout(10_000) })) as Promise<{ requestId: string; pollToken: string }>;
}
export async function pollTenantJoin(base: string, requestId: string, pollToken: string, transport: AgentNetClientTransport = {}): Promise<{ status: string }> {
  const result = await responseBody(await (transport.fetch ?? fetch)(checkBase(base, transport) + API + '/tenant-join/status', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId, pollToken }), redirect: 'error', signal: AbortSignal.timeout(10_000) })) as { status?: unknown };
  return { status: typeof result.status === 'string' ? result.status : 'pending' };
}
const DIRECT_STORAGE_RETRY_MS = 10 * 60_000;
export const DIRECT_READ_HEADER_TIMEOUT_MS = 6_000;
type DirectReadOutcome =
  | { kind: 'ok'; response: Response }
  | { kind: 'refused'; response: Response }
  | { kind: 'httpError'; status: number }
  | { kind: 'unreachable' };
type DirectReadBodyFallback = {
  target: DirectMediaRequest;
  role: 'accelerate' | 'primary';
};
type DirectUploadOutcome =
  | { ok: true; elapsedMs: number }
  | { ok: false; rejected?: number; unreachable: boolean; retryable: boolean };
function isRetryableDirectStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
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
function parseResponseByteBounds(response: Response): { baseOffset: number; expectedEnd?: number } | undefined {
  const contentRange = response.headers.get('content-range');
  if (contentRange) {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim());
    if (match) return { baseOffset: Number(match[1]), expectedEnd: Number(match[2]) };
    return undefined;
  }
  if (response.status === 200) {
    const lengthHeader = response.headers.get('content-length');
    if (lengthHeader && /^\d+$/.test(lengthHeader.trim())) {
      const len = Number(lengthHeader.trim());
      return { baseOffset: 0, expectedEnd: len > 0 ? len - 1 : undefined };
    }
    return { baseOffset: 0 };
  }
  return undefined;
}
export class AgentNetClient {
  readonly base: string;
  private readonly directUploads = new Map<string, { preferAccelerate: boolean }>();
  private readonly directReads = new Map<string, { grant: DirectMediaGrant; until: number }>();
  private readonly mediaRoute: DirectMediaRouteState;
  private readonly clockOffsets: AgentNetClockOffsetStore;
  private seenRouteGeneration: number;
  private directUnreachableUntil = 0;
  constructor(base: string, readonly identity: Identity, readonly certificate: DeviceCertificate, readonly rootPublicKey: string, readonly delegation?: Delegation, readonly transport: AgentNetClientTransport = {}) {
    this.base = checkBase(base, transport);
    this.mediaRoute = transport.mediaRoute ?? new DirectMediaRouteState(transport.now ?? Date.now);
    this.clockOffsets = transport.clockOffsets ?? sharedAgentNetClockOffsets;
    this.seenRouteGeneration = this.mediaRoute.generation;
    if (!delegation && (!verifyCertificate(rootPublicKey, certificate) || certificate.deviceId !== identity.deviceId || certificate.signingKey !== identity.signingKey || certificate.transportKey !== identity.transportKey)) throw new Error('IDENTITY_CERTIFICATE_MISMATCH');
    if (delegation && (!verifyDelegation(rootPublicKey, delegation) || delegation.guestDeviceId !== identity.deviceId
      || delegation.guestSigningKey !== identity.signingKey || delegation.guestTransportKey !== identity.transportKey
      || delegation.issuerCertificate.signature !== certificate.signature)) throw new Error('IDENTITY_DELEGATION_MISMATCH');
  }
  clockOffsetStore(): AgentNetClockOffsetStore { return this.clockOffsets; }
  clockOffsetMs(): number { return this.clockOffsets.offsetMs(this.base); }
  proofNow(): number { return this.clockOffsets.proofNow(this.base); }
  syncClockOffsetFromDate(rawDate: string | null | undefined, signedOffsetMs?: number): boolean {
    return this.clockOffsets.syncFromDateHeader(this.base, rawDate, signedOffsetMs);
  }
  private syncClockOffset(response: Response, signedOffsetMs?: number): boolean {
    if (response.redirected) {
      return signedOffsetMs !== undefined && this.clockOffsets.hasDiverged(this.base, signedOffsetMs);
    }
    return this.syncClockOffsetFromDate(extractDateHeader(response.headers), signedOffsetMs);
  }
  path(resource: string): string { return API + (this.delegation ? '/guest' : '') + resource; }
  header(method: string, path: string, body: string | Uint8Array = '', now = this.proofNow()): string {
    return this.delegation ? guestAuthorization(this.identity, this.delegation, method, path, body, now) : authorization(this.identity, this.certificate, method, path, body, now);
  }
  async request<T = Record<string, unknown>>(method: string, resource: string, input?: unknown, options?: { signal?: AbortSignal; retryClockSkew?: boolean; rebuildInput?: () => unknown }): Promise<T> {
    return this.requestWithClockRetry<T>(method, resource, input, options, options?.retryClockSkew === false);
  }
  private async requestWithClockRetry<T = Record<string, unknown>>(method: string, resource: string, input: unknown, options: { signal?: AbortSignal; retryClockSkew?: boolean; rebuildInput?: () => unknown } | undefined, retriedClockSkew: boolean): Promise<T> {
    const path = this.path(resource);
    const body = input === undefined ? '' : JSON.stringify(input);
    const signedOffset = this.clockOffsetMs();
    const authorization = this.header(method, path, body);
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10_000);
    const abort = () => controller.abort();
    if (options?.signal?.aborted) controller.abort();
    else options?.signal?.addEventListener('abort', abort, { once: true });
    const readTransport = async <R>(read: () => Promise<R>, status?: number, retryAt?: number): Promise<R> => {
      try { return await read(); }
      catch (error) {
        if (!options?.signal?.aborted) {
          if (status && status >= 400) throw new AgentNetClientError(status, 'AGENT_NET_REQUEST_FAILED', retryAt);
          if (controller.signal.aborted) throw new AgentNetClientError(0, 'AGENT_NET_REQUEST_TIMEOUT');
          if (error instanceof TypeError || (error as { name?: unknown } | null)?.name === 'AbortError') {
            throw new AgentNetClientError(0, 'AGENT_NET_NETWORK_ERROR');
          }
        }
        throw error;
      }
    };
    let shouldRetryClockSkew = false;
    try {
      const response = await readTransport(() => (this.transport.fetch ?? fetch)(this.base + path, {
        method, headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}), redirect: 'error', signal: controller.signal,
      }));
      const clockAdjusted = this.syncClockOffset(response, signedOffset);
      const retryAt = response.status === 429 || response.status === 503 ? retryDeadline(response.headers) : undefined;
      const result = await readTransport(() => response.json(), response.status, retryAt) as { error?: { code?: string } };
      if (!response.ok) {
        const code = result.error?.code ?? 'AGENT_NET_REQUEST_FAILED';
        const clockSkewDenied = response.status === 401 && code === 'PROOF_INVALID'
          || response.status === 403 && code === 'GRANT_INVALID' && Boolean(options?.rebuildInput);
        if (!retriedClockSkew && clockAdjusted && clockSkewDenied) {
          shouldRetryClockSkew = true;
        } else {
          throw new AgentNetClientError(response.status, code, retryAt);
        }
      } else {
        return result as T;
      }
    } finally { clearTimeout(timer); options?.signal?.removeEventListener('abort', abort); }
    if (shouldRetryClockSkew) {
      return this.requestWithClockRetry<T>(method, resource, options?.rebuildInput ? options.rebuildInput() : input, options, true);
    }
    throw new AgentNetClientError(401, 'PROOF_INVALID');
  }
  async directory(signal?: AbortSignal): Promise<DeviceView[]> {
    const result = await this.request<{ rootPublicKey: string; devices: DeviceView[] }>('GET', '/directory', undefined, signal ? { signal } : undefined);
    if (result.rootPublicKey !== this.rootPublicKey || !Array.isArray(result.devices)
      || result.devices.some((d) => !this.trustedDirectoryEntry(d))) throw new Error('UNTRUSTED_DIRECTORY');
    return result.devices;
  }
  async directorySnapshot(signal?: AbortSignal): Promise<{ devices: DeviceView[]; delegations?: Delegation[] }> {
    const result = await this.request<{ rootPublicKey: string; devices: DeviceView[]; delegations?: Delegation[] }>(
      'GET', '/directory', undefined, signal ? { signal } : undefined);
    if (result.rootPublicKey !== this.rootPublicKey || !Array.isArray(result.devices)
      || result.devices.some((d) => !this.trustedDirectoryEntry(d))) throw new Error('UNTRUSTED_DIRECTORY');
    if (result.delegations !== undefined) {
      if (!Array.isArray(result.delegations)
        || result.delegations.some((d) => !verifyDelegation(this.rootPublicKey, d)
          || d.networkId !== this.certificate.networkId
          || !delegationVisibleTo(d, this.identity, this.delegation))) {
        throw new Error('UNTRUSTED_DELEGATION');
      }
    }
    return { devices: result.devices, ...(result.delegations !== undefined ? { delegations: result.delegations } : {}) };
  }
  private trustedDirectoryEntry(device: DeviceView): boolean {
    const c = device?.certificate;
    return !!c && c.issuedAt <= Date.now() + 30_000 && verifyCertificate(this.rootPublicKey, c, c.issuedAt)
      && c.networkId === this.certificate.networkId && c.subject === this.certificate.subject;
  }
  async connect(options: { instance?: string } = {}): Promise<AgentNetUplink> {
    return this.connectWithClockRetry(options.instance, false);
  }
  private async probeClockOffsetFromInfo(signedOffset: number): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    unrefTimer(timer);
    try {
      const response = await (this.transport.fetch ?? fetch)(this.base + API + '/info', {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return this.syncClockOffset(response, signedOffset);
    } catch {
      return this.clockOffsets.hasDiverged(this.base, signedOffset);
    } finally {
      clearTimeout(timer);
    }
  }
  private async connectWithClockRetry(instance: string | undefined, retriedClockSkew: boolean): Promise<AgentNetUplink> {
    const path = this.path('/ws');
    const signedOffset = this.clockOffsetMs();
    let sawDateHeader = false;
    try {
      return await AgentNetUplink.open(this.base.replace(/^http/, 'ws') + path, this.header('GET', path), (devices, delegations, requests) => {
        if (devices.some((d) => !this.trustedDirectoryEntry(d))) throw new Error('UNTRUSTED_DIRECTORY');
        if (delegations.some((d) => !verifyDelegation(this.rootPublicKey, d) || d.networkId !== this.certificate.networkId
          || !delegationVisibleTo(d, this.identity, this.delegation))) throw new Error('UNTRUSTED_DELEGATION');
        if (requests.length > MAX_ACCEPTED_DELEGATION_REQUESTS || requests.some(r => this.delegation || !delegationRequestPolicyValid(r, this.certificate))) throw new Error('UNTRUSTED_DELEGATION_REQUEST');
      }, this.transport.createWebSocket, (_statusCode, headers) => {
        const date = extractDateHeader(headers);
        if (date) {
          sawDateHeader = true;
          this.syncClockOffsetFromDate(date, signedOffset);
        }
      }, (headers) => {
        const date = extractDateHeader(headers);
        if (date) this.syncClockOffsetFromDate(date, signedOffset);
      }, instance);
    } catch (error) {
      if (!retriedClockSkew && error instanceof Error && error.message === 'AGENT_NET_UPGRADE_401') {
        let clockAdjusted = this.clockOffsets.hasDiverged(this.base, signedOffset);
        if (!clockAdjusted && !sawDateHeader) {
          clockAdjusted = await this.probeClockOffsetFromInfo(signedOffset);
        }
        if (clockAdjusted) {
          return this.connectWithClockRetry(instance, true);
        }
      }
      throw error;
    }
  }
  async acceptDelegationRequest(request: DelegationRequest, assertCurrent: () => void,
    signal?: AbortSignal): Promise<Delegation> {
    assertCurrent();
    if (this.delegation || !delegationRequestPolicyValid(request, this.certificate)
      || request.guestTransportKey === this.identity.transportKey) throw new Error('UNTRUSTED_DELEGATION_REQUEST');
    const expiresAt = Math.min(request.expiresAt, this.certificate.expiresAt);
    if (expiresAt <= request.requestedAt) throw new Error('DELEGATION_REQUEST_EXPIRED');
    let previous: Delegation | undefined;
    try { previous = (await this.request<{ delegation: Delegation }>('GET', '/grants/' + request.id, undefined, { signal })).delegation; }
    catch (error) { if (!(error instanceof AgentNetClientError) || error.status !== 404) throw error; }
    assertCurrent();
    const issuedAt = Math.max(Math.min(this.proofNow(), Date.now()), request.requestedAt);
    if (expiresAt <= issuedAt) throw new Error('DELEGATION_REQUEST_EXPIRED');
    let delegation = createDelegation(this.identity, this.certificate, { id: request.id, kind: request.kind,
      resourceId: request.resourceId, scope: request.scope, now: issuedAt, lifetimeMs: expiresAt - issuedAt,
      guest: { deviceId: request.guestDeviceId, signingKey: request.guestSigningKey, transportKey: request.guestTransportKey } });
    if (previous && verifyDelegation(this.rootPublicKey, previous) && delegationPrincipalMatches(previous, delegation) && previous.executors) {
      const plain = { ...delegation, executors: previous.executors.filter(e => e.expiresAt > issuedAt && e.expiresAt <= delegation.expiresAt) };
      delegation = { ...plain, signature: signature(this.identity.signingPrivateKey, delegationPayload(plain)) };
    }
    assertCurrent(); await this.request('POST', '/grants', { delegation, ...(previous ? { previousSignature: previous.signature } : {}) }, { signal }); assertCurrent();
    return delegation;
  }
  async uploadMedia(recipient: string, ciphertext: Uint8Array): Promise<string> {
    const created = await this.request<{ id: string; chunkBytes: number }>('POST', '/media', { recipient, size: ciphertext.byteLength });
    for (let offset = 0; offset < ciphertext.byteLength; offset += created.chunkBytes) {
      await this.request('PUT', '/media/' + created.id, { offset, data: Buffer.from(ciphertext.subarray(offset, offset + created.chunkBytes)).toString('base64url') });
    }
    return created.id;
  }
  async downloadMedia(id: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.mediaResponse(id)).arrayBuffer());
  }
  async createMedia(recipient: string, size: number, signal?: AbortSignal): Promise<{ id: string; chunkBytes: number }> {
    const created = await this.request<{ id: string; chunkBytes: number; transfer?: unknown; preferAccelerate?: unknown }>('POST', '/media',
      { recipient, size, chunkFormat: 'binary-v1', ...(this.directReachable() ? { transfer: MEDIA_TRANSFER_DIRECT } : {}) }, { signal });
    if (created.transfer === MEDIA_TRANSFER_DIRECT) {
      if (this.directUploads.size >= 64) this.directUploads.delete(this.directUploads.keys().next().value!);
      this.directUploads.set(created.id, { preferAccelerate: created.preferAccelerate === true });
    }
    return { id: created.id, chunkBytes: created.chunkBytes };
  }
  private nowMs(): number { return this.transport.now ? this.transport.now() : Date.now(); }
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
  private async sendDirectUpload(target: DirectMediaRequest, body: Uint8Array, timeoutMs: number, signal?: AbortSignal): Promise<DirectUploadOutcome> {
    const startedAt = this.nowMs();
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    unrefTimer(timer);
    try {
      const response = await (this.transport.fetch ?? fetch)(target.url, {
        method: target.method,
        headers: target.headers,
        body: new Uint8Array(body),
        redirect: 'error',
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return { ok: true, elapsedMs: Math.max(0, this.nowMs() - startedAt) };
      return { ok: false, rejected: response.status, unreachable: false, retryable: isRetryableDirectStatus(response.status) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, unreachable: true, retryable: true };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  private async putDirectMediaChunk(id: string, offset: number, body: Uint8Array, signal?: AbortSignal): Promise<{ received: number; complete: boolean }> {
    this.syncRouteGeneration();
    const resource = '/media/' + encodeURIComponent(id);
    const md5 = createHash('md5').update(body).digest('base64');
    const grant = this.directGrant(await this.request<{ request?: unknown; accelerate?: unknown; preferAccelerate?: unknown }>('POST', resource + '/upload', { offset, size: body.length, md5 }, { signal }));
    const noAccelerateTimeoutMs = this.transport.directUploadTimeoutMs ?? DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS;
    const fallbackTimeoutMs = this.transport.directUploadTimeoutMs ?? DIRECT_UPLOAD_FALLBACK_TIMEOUT_MS;
    const primaryCutoffMs = this.transport.directUploadPrimaryCutoffMs
      ? this.transport.directUploadPrimaryCutoffMs(body.length)
      : directUploadPrimaryCutoffMs(body.length);
    const useAccelerateFirst = !!grant.accelerate && this.mediaRoute.prefersAccelerate(grant.preferAccelerate);
    const firstTarget = useAccelerateFirst ? grant.accelerate! : grant.request;
    const firstTimeoutMs = !grant.accelerate
      ? noAccelerateTimeoutMs
      : useAccelerateFirst
        ? fallbackTimeoutMs
        : primaryCutoffMs;
    const firstOutcome = await this.sendDirectUpload(firstTarget, body, firstTimeoutMs, signal);
    let result = await this.request<{ received: number; complete: boolean }>('POST', resource + '/commit', undefined, { signal });
    if (result.received === offset + body.length) {
      if (useAccelerateFirst) this.mediaRoute.noteAccelerateHealthy();
      else this.mediaRoute.notePrimaryUploadOutcome(body.length, firstOutcome.ok ? firstOutcome.elapsedMs : 0, !!grant.accelerate);
      if (result.complete) this.directUploads.delete(id);
      return result;
    }
    let primaryOutcome: DirectUploadOutcome | undefined = useAccelerateFirst ? undefined : firstOutcome;
    if (result.received === offset && grant.accelerate && !firstOutcome.ok && (useAccelerateFirst || firstOutcome.retryable)) {
      const secondTarget = useAccelerateFirst ? grant.request : grant.accelerate;
      if (useAccelerateFirst) this.mediaRoute.clearAccelerate();
      const secondOutcome = await this.sendDirectUpload(secondTarget, body, fallbackTimeoutMs, signal);
      if (useAccelerateFirst) primaryOutcome = secondOutcome;
      result = await this.request<{ received: number; complete: boolean }>('POST', resource + '/commit', undefined, { signal });
      if (result.received === offset + body.length) {
        if (useAccelerateFirst) this.mediaRoute.notePrimaryHealthy();
        else this.mediaRoute.preferAccelerate();
        if (result.complete) this.directUploads.delete(id);
        return result;
      }
    }
    const finalOutcome = primaryOutcome ?? firstOutcome;
    if (!finalOutcome.ok && finalOutcome.unreachable && result.received === offset) {
      this.directUploads.delete(id); this.directUnreachable();
      return this.putMediaChunk(id, offset, body, signal);
    }
    const rejected = !finalOutcome.ok ? finalOutcome.rejected : undefined;
    if (result.received !== offset + body.length) throw new AgentNetClientError(rejected ?? 0, rejected ? 'MEDIA_STORAGE_REJECTED' : 'MEDIA_OFFSET_MISMATCH');
    if (result.complete) this.directUploads.delete(id);
    return result;
  }
  async putMediaChunk(id: string, offset: number, body: Uint8Array, signal?: AbortSignal): Promise<{ received: number; complete: boolean }> {
    if (!Number.isSafeInteger(offset) || offset < 0 || body.length === 0 || body.length > MAX_MEDIA_BINARY_CHUNK_BYTES) throw new Error('INVALID_MEDIA_CHUNK');
    if (this.directUploads.has(id)) return this.putDirectMediaChunk(id, offset, body, signal);
    const path = this.path('/media/' + encodeURIComponent(id) + '?offset=' + offset);
    const digest = sha256(body);
    const timeoutSignal = AbortSignal.timeout(600_000);
    const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    for (let attempt = 0; attempt < 2; attempt++) {
      const signedOffset = this.clockOffsetMs();
      const response = await (this.transport.fetch ?? fetch)(this.base + path, {
        method: 'PUT', headers: { authorization: this.header('PUT', path, body), 'content-type': 'application/octet-stream', 'x-agent-net-content-sha256': digest },
        body: new Uint8Array(body), redirect: 'error', signal: fetchSignal,
      });
      const clockAdjusted = this.syncClockOffset(response, signedOffset);
      if (!response.ok && attempt === 0 && response.status === 401 && clockAdjusted) {
        const result = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        const code = result?.error?.code ?? 'AGENT_NET_REQUEST_FAILED';
        if (code === 'PROOF_INVALID') continue;
        throw new AgentNetClientError(response.status, code);
      }
      return await responseBody(response) as { received: number; complete: boolean };
    }
    throw new AgentNetClientError(401, 'PROOF_INVALID');
  }
  async mediaResponse(id: string, range?: string, signal?: AbortSignal): Promise<Response> {
    const cached = this.directReachable() ? this.directReads.get(id) : undefined;
    if (cached && cached.until > this.nowMs()) {
      const response = await this.directRead(cached.grant, range, signal);
      if (response && response.status !== 403) return response;
      await response?.body?.cancel().catch(() => undefined); this.directReads.delete(id);
    }
    const direct = this.directReachable();
    const path = this.path('/media/' + encodeURIComponent(id));
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 30_000); unrefTimer(timer);
    let response!: Response;
    try {
      const fetchSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      for (let attempt = 0; attempt < 2; attempt++) {
        const signedOffset = this.clockOffsetMs();
        response = await (this.transport.fetch ?? fetch)(this.base + path, { headers: { authorization: this.header('GET', path),
          ...(direct ? { [MEDIA_TRANSFER_HEADER]: MEDIA_TRANSFER_DIRECT } : {}), ...(range ? { range } : {}) }, redirect: 'error', signal: fetchSignal });
        const clockAdjusted = this.syncClockOffset(response, signedOffset);
        if (!response.ok && attempt === 0 && response.status === 401 && clockAdjusted) {
          const result = await response.json().catch(() => null) as { error?: { code?: string } } | null;
          const code = result?.error?.code ?? 'AGENT_NET_REQUEST_FAILED';
          if (code === 'PROOF_INVALID') continue;
          throw new AgentNetClientError(response.status, code);
        }
        break;
      }
      if (response.ok && response.headers.get(MEDIA_TRANSFER_HEADER) === MEDIA_TRANSFER_DIRECT) {
        const grant = this.directGrant(await response.json());
        const minExpiry = grant.accelerate ? Math.min(grant.request.expiresAt, grant.accelerate.expiresAt) : grant.request.expiresAt;
        if (this.directReads.size >= 64) this.directReads.delete(this.directReads.keys().next().value!);
        this.directReads.set(id, { grant, until: Math.min(minExpiry - 30_000, this.nowMs() + 10 * 60_000) });
        clearTimeout(timer);
        const read = await this.directRead(grant, range, signal);
        if (!read) return await this.mediaResponse(id, range, signal);
        if (read.status === 403) {
          await read.body?.cancel().catch(() => undefined); this.directReads.delete(id);
          throw new AgentNetClientError(403, 'MEDIA_STORAGE_READ_FAILED');
        }
        return read;
      }
    } finally { clearTimeout(timer); }
    if (!response.ok) await responseBody(response);
    return response;
  }
  private wrapDirectReadResponse(
    response: Response,
    firstChunk: Uint8Array,
    initialReader: ReadableStreamDefaultReader<Uint8Array>,
    initialAbort: AbortController,
    startedAt: number,
    idleTimeoutMs: number,
    callerSignal: AbortSignal | undefined,
    bodyFallback: DirectReadBodyFallback | undefined,
  ): Response {
    const bounds = bodyFallback ? parseResponseByteBounds(response) : undefined;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = initialReader;
    let activeAbort = initialAbort;
    let pendingFirst: Uint8Array | null = firstChunk;
    let delivered = 0;
    let switched = false;
    const fetchRemainingFallback = async (fromOffset: number): Promise<ReadableStreamDefaultReader<Uint8Array>> => {
      const rangeHeader = bounds?.expectedEnd !== undefined
        ? `bytes=${fromOffset}-${bounds.expectedEnd}`
        : `bytes=${fromOffset}-`;
      const nextAbort = new AbortController();
      const timer = setTimeout(() => nextAbort.abort(), idleTimeoutMs); unrefTimer(timer);
      try {
        const fetchSignal = callerSignal ? AbortSignal.any([callerSignal, nextAbort.signal]) : nextAbort.signal;
        const res = await (this.transport.fetch ?? fetch)(bodyFallback!.target.url, {
          method: bodyFallback!.target.method,
          headers: { ...bodyFallback!.target.headers, range: rangeHeader },
          redirect: 'error',
          signal: fetchSignal,
        });
        const contentRange = (res.headers.get('content-range') ?? '').trim();
        const expectedPrefix = bounds?.expectedEnd !== undefined
          ? `bytes ${fromOffset}-${bounds.expectedEnd}/`
          : `bytes ${fromOffset}-`;
        if (res.status !== 206 || !res.body || !contentRange.startsWith(expectedPrefix)) {
          await res.body?.cancel().catch(() => undefined);
          nextAbort.abort();
          throw new AgentNetClientError(res.status, 'MEDIA_STORAGE_READ_FAILED');
        }
        activeAbort = nextAbort;
        return res.body.getReader();
      } catch (error) {
        nextAbort.abort();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (pendingFirst !== null) {
          const chunk = pendingFirst;
          pendingFirst = null;
          if (chunk.byteLength > 0) {
            delivered += chunk.byteLength;
            controller.enqueue(chunk);
            return;
          }
        }
        for (;;) {
          if (!activeReader) { controller.close(); return; }
          const idleAbort = new AbortController();
          const idleTimer = setTimeout(() => { activeAbort.abort(); idleAbort.abort(); }, idleTimeoutMs);
          unrefTimer(idleTimer);
          const chunkSignal = callerSignal ? AbortSignal.any([callerSignal, idleAbort.signal]) : idleAbort.signal;
          let next: ReadableStreamReadResult<Uint8Array>;
          try {
            next = await readChunkWithSignal(activeReader, chunkSignal);
          } catch (error) {
            clearTimeout(idleTimer);
            await activeReader.cancel().catch(() => undefined);
            activeReader = null;
            activeAbort.abort();
            if (!switched && bodyFallback && bounds && !callerSignal?.aborted) {
              switched = true;
              if (bodyFallback.role === 'primary') this.mediaRoute.clearAccelerate();
              const nextOffset = bounds.baseOffset + delivered;
              if (bounds.expectedEnd !== undefined && nextOffset > bounds.expectedEnd) {
                controller.close();
                return;
              }
              activeReader = await fetchRemainingFallback(nextOffset);
              if (bodyFallback.role === 'accelerate') this.mediaRoute.preferAccelerate();
              else this.mediaRoute.notePrimaryHealthy();
              continue;
            }
            throw error;
          }
          clearTimeout(idleTimer);
          if (next.done) {
            activeReader = null;
            if (!switched && bodyFallback?.role === 'accelerate' && isSlowDirectUpload(delivered, Math.max(0, this.nowMs() - startedAt))) {
              this.mediaRoute.notePrimarySlow();
            }
            controller.close();
            return;
          }
          if (next.value.byteLength > 0) {
            delivered += next.value.byteLength;
            controller.enqueue(next.value);
            return;
          }
        }
      },
      cancel: async () => {
        pendingFirst = null;
        activeAbort.abort();
        const reader = activeReader;
        activeReader = null;
        if (reader) await reader.cancel().catch(() => undefined);
      },
    });
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  private async fetchDirectRead(
    target: DirectMediaRequest,
    range: string | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    options: { awaitFirstChunk?: boolean; callerSignal?: AbortSignal; bodyFallback?: DirectReadBodyFallback } = {},
  ): Promise<DirectReadOutcome> {
    const callerSignal = options.callerSignal ?? signal;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs); unrefTimer(timer);
    let keepAliveReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const fetchSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      let response: Response;
      try {
        response = await (this.transport.fetch ?? fetch)(target.url, {
          method: target.method,
          headers: { ...target.headers, ...(range ? { range } : {}) },
          redirect: 'error',
          signal: fetchSignal,
        });
      } catch (error) {
        if (callerSignal?.aborted) throw error;
        return { kind: 'unreachable' };
      }
      if (response.status === 403) return { kind: 'refused', response };
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { kind: 'httpError', status: response.status };
      }
      if (!options.awaitFirstChunk || !response.body) return { kind: 'ok', response };
      const startedAt = this.nowMs();
      const reader = response.body.getReader();
      keepAliveReader = reader;
      let first: ReadableStreamReadResult<Uint8Array>;
      try {
        first = await readChunkWithSignal(reader, fetchSignal);
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        deadline.abort();
        keepAliveReader = undefined;
        if (callerSignal?.aborted) throw error;
        return { kind: 'unreachable' };
      }
      keepAliveReader = undefined;
      if (first.done) {
        return {
          kind: 'ok',
          response: new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers }),
        };
      }
      return {
        kind: 'ok',
        response: this.wrapDirectReadResponse(response, first.value, reader, deadline, startedAt, timeoutMs, callerSignal, options.bodyFallback),
      };
    } finally {
      clearTimeout(timer);
      if (keepAliveReader) void keepAliveReader.cancel().catch(() => undefined);
    }
  }
  private throwDirectReadStatus(status: number): never {
    throw new AgentNetClientError(status, status === 416 ? 'INVALID_MEDIA_RANGE' : 'MEDIA_STORAGE_READ_FAILED');
  }
  private async directRead(grant: DirectMediaGrant, range: string | undefined, signal?: AbortSignal): Promise<Response | undefined> {
    this.syncRouteGeneration();
    const timeoutMs = this.transport.directReadTimeoutMs ?? DIRECT_READ_HEADER_TIMEOUT_MS;
    if (!grant.accelerate) {
      const outcome = await this.fetchDirectRead(grant.request, range, signal, timeoutMs);
      if (outcome.kind === 'ok') { this.mediaRoute.notePrimaryHealthy(); return outcome.response; }
      if (outcome.kind === 'refused') return outcome.response;
      if (outcome.kind === 'httpError') this.throwDirectReadStatus(outcome.status);
      this.directUnreachable();
      return undefined;
    }
    if (this.mediaRoute.prefersAccelerate(grant.preferAccelerate)) {
      const first = await this.fetchDirectRead(grant.accelerate, range, signal, timeoutMs, {
        awaitFirstChunk: true,
        callerSignal: signal,
        bodyFallback: { target: grant.request, role: 'primary' },
      });
      if (first.kind === 'ok') { this.mediaRoute.noteAccelerateHealthy(); return first.response; }
      if (first.kind === 'refused') await first.response.body?.cancel().catch(() => undefined);
      this.mediaRoute.clearAccelerate();
      const fallback = await this.fetchDirectRead(grant.request, range, signal, timeoutMs);
      if (fallback.kind === 'ok') { this.mediaRoute.notePrimaryHealthy(); return fallback.response; }
      if (fallback.kind === 'refused') return fallback.response;
      if (fallback.kind === 'httpError') this.throwDirectReadStatus(fallback.status);
      this.directUnreachable();
      return undefined;
    }
    return this.hedgedDirectRead(grant.request, grant.accelerate, range, signal, timeoutMs);
  }
  private hedgedDirectRead(
    primary: DirectMediaRequest,
    accelerate: DirectMediaRequest,
    range: string | undefined,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<Response | undefined> {
    const hedgeDelayMs = this.transport.directReadHedgeDelayMs ?? DIRECT_READ_HEDGE_DELAY_MS;
    return new Promise<Response | undefined>((resolve, reject) => {
      const primaryController = new AbortController();
      const accelerateController = new AbortController();
      let settled = false;
      let accelerateStarted = false;
      let primaryOutcome: DirectReadOutcome | undefined;
      let accelerateOutcome: DirectReadOutcome | undefined;
      let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (hedgeTimer !== undefined) { clearTimeout(hedgeTimer); hedgeTimer = undefined; }
        signal?.removeEventListener('abort', onCallerAbort);
      };
      const finishResolve = (value: Response | undefined) => {
        if (settled) {
          if (value) void value.body?.cancel().catch(() => undefined);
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
        primaryController.abort();
        accelerateController.abort();
        reject(error);
      };
      const onCallerAbort = () => {
        primaryController.abort();
        accelerateController.abort();
        finishReject(signal?.reason ?? new Error('MEDIA_CANCELLED'));
      };
      if (signal?.aborted) {
        onCallerAbort();
        return;
      }
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      const maybeFinishAfterBoth = () => {
        if (settled || !primaryOutcome || !accelerateStarted || !accelerateOutcome) return;
        if (primaryOutcome.kind === 'refused') {
          if (accelerateOutcome.kind === 'refused') void accelerateOutcome.response.body?.cancel().catch(() => undefined);
          finishResolve(primaryOutcome.response);
          return;
        }
        if (primaryOutcome.kind === 'httpError' && !isRetryableDirectStatus(primaryOutcome.status)) {
          if (accelerateOutcome.kind === 'refused') void accelerateOutcome.response.body?.cancel().catch(() => undefined);
          try { this.throwDirectReadStatus(primaryOutcome.status); } catch (error) { finishReject(error); }
          return;
        }
        if (accelerateOutcome.kind === 'refused') void accelerateOutcome.response.body?.cancel().catch(() => undefined);
        if (primaryOutcome.kind === 'httpError') {
          try { this.throwDirectReadStatus(primaryOutcome.status); } catch (error) { finishReject(error); }
          return;
        }
        this.directUnreachable();
        finishResolve(undefined);
      };
      const startAccelerate = () => {
        if (settled || accelerateStarted) return;
        accelerateStarted = true;
        if (hedgeTimer !== undefined) { clearTimeout(hedgeTimer); hedgeTimer = undefined; }
        const accelerateSignal = signal ? AbortSignal.any([signal, accelerateController.signal]) : accelerateController.signal;
        void this.fetchDirectRead(accelerate, range, accelerateSignal, timeoutMs, {
          awaitFirstChunk: true,
          callerSignal: signal,
          bodyFallback: { target: primary, role: 'primary' },
        }).then((outcome) => {
          if (settled) {
            if (outcome.kind === 'ok' || outcome.kind === 'refused') void outcome.response.body?.cancel().catch(() => undefined);
            return;
          }
          accelerateOutcome = outcome;
          if (outcome.kind === 'ok') {
            primaryController.abort();
            this.mediaRoute.preferAccelerate();
            finishResolve(outcome.response);
            return;
          }
          maybeFinishAfterBoth();
        }, (error) => {
          if (signal?.aborted) finishReject(error);
          else {
            accelerateOutcome = { kind: 'unreachable' };
            maybeFinishAfterBoth();
          }
        });
      };
      hedgeTimer = setTimeout(startAccelerate, hedgeDelayMs);
      unrefTimer(hedgeTimer);
      const primarySignal = signal ? AbortSignal.any([signal, primaryController.signal]) : primaryController.signal;
      void this.fetchDirectRead(primary, range, primarySignal, timeoutMs, {
        awaitFirstChunk: true,
        callerSignal: signal,
        bodyFallback: { target: accelerate, role: 'accelerate' },
      }).then((outcome) => {
        if (settled) {
          if (outcome.kind === 'ok' || outcome.kind === 'refused') void outcome.response.body?.cancel().catch(() => undefined);
          return;
        }
        primaryOutcome = outcome;
        if (outcome.kind === 'ok') {
          accelerateController.abort();
          this.mediaRoute.notePrimaryHealthy();
          finishResolve(outcome.response);
          return;
        }
        if (outcome.kind === 'refused' && !accelerateStarted) {
          finishResolve(outcome.response);
          return;
        }
        if (outcome.kind === 'httpError' && !isRetryableDirectStatus(outcome.status) && !accelerateStarted) {
          try { this.throwDirectReadStatus(outcome.status); } catch (error) { finishReject(error); }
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
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), 60_000); unrefTimer(timer);
    const onByteProgress = (bytes: number) => {
      if (controller.signal.aborted || signal?.aborted || !Number.isFinite(bytes) || bytes <= 0) return;
      clearTimeout(timer); timer = setTimeout(() => controller.abort(), 60_000); unrefTimer(timer);
    };
    try {
      const response = await this.mediaResponse(id, range, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
      return await consume(response, onByteProgress);
    } finally { clearTimeout(timer); controller.abort(); }
  }
}
const DELEGATION_APPROVER_TRANSIENT_BACKOFF_MS = [1_000, 5_000, 15_000, 60_000] as const;
const DELEGATION_APPROVER_REJECTED_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000] as const;
const DELEGATION_APPROVER_MIN_REISSUE_MS = 3_000;
const DELEGATION_APPROVER_MAX_RETRY_WAIT_MS = 600_000;
const DELEGATION_APPROVER_MAX_TRACKED = 512;
export function createDelegationApprover(client: AgentNetClient, assertCurrent: () => void,
  authorize: (request: DelegationRequest) => Promise<boolean>,
  onError: (code: string, request: DelegationRequest, error: unknown, phase: 'authorize' | 'issue') => void = () => undefined,
  onIssued: (request: DelegationRequest, delegation: Delegation) => void = () => undefined) {
  let closed = false;
  const latest = new Map<string, DelegationRequest>(), pending = new Map<string, DelegationRequest>();
  const running = new Map<string, AbortController>();
  type IssuedEntry = { requestExpiresAt: number; issuedAt: number; monoIssuedAt: number; reissueReady: boolean };
  type FailureEntry = { count: number; waitMs: number; retryAt: number; monoRetryAt: number; ready: boolean };
  type RetryTarget = { kind: 'failure'; record: FailureEntry } | { kind: 'reissue'; record: IssuedEntry };
  const issuedUntil = new Map<string, IssuedEntry>();
  const failures = new Map<string, FailureEntry>();
  const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; target: RetryTarget }>();
  const identity = (r: DelegationRequest) => JSON.stringify([
    r.id, r.kind, r.resourceId, r.networkId, r.hostDeviceId, r.guestDeviceId,
    r.guestSigningKey, r.guestTransportKey, r.scope.memberId, r.scope.guestSubject, r.scope.memberVersion,
  ]);
  const setBounded = <V>(map: Map<string, V>, key: string, value: V) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > DELEGATION_APPROVER_MAX_TRACKED) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const clearRetryTimer = (key: string) => {
    const entry = timers.get(key);
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      timers.delete(key);
    }
  };
  const remainingReissueMs = (issued: IssuedEntry, wallNow: number, monoNow: number): number => {
    if (issued.reissueReady) return 0;
    const monoWait = DELEGATION_APPROVER_MIN_REISSUE_MS - (monoNow - issued.monoIssuedAt);
    const wallWait = DELEGATION_APPROVER_MIN_REISSUE_MS - (wallNow - issued.issuedAt);
    if (monoWait <= 0 || wallWait <= 0) {
      issued.reissueReady = true;
      return 0;
    }
    return Math.min(DELEGATION_APPROVER_MIN_REISSUE_MS, monoWait, wallWait);
  };
  const remainingFailureMs = (failed: FailureEntry, wallNow: number, monoNow: number): number => {
    if (failed.ready) return 0;
    const monoWait = failed.monoRetryAt - monoNow;
    const wallWait = failed.retryAt - wallNow;
    if (monoWait <= 0 || wallWait <= 0) {
      failed.ready = true;
      return 0;
    }
    return Math.min(failed.waitMs, monoWait, wallWait);
  };
  const scheduleRetry = (key: string, waitMs: number, target: RetryTarget) => {
    clearRetryTimer(key);
    while (timers.size >= DELEGATION_APPROVER_MAX_TRACKED) {
      const oldest = timers.keys().next().value;
      if (oldest === undefined) break;
      clearRetryTimer(oldest);
    }
    const delay = Math.max(0, waitMs);
    const timer = setTimeout(() => {
      if (timers.get(key)?.timer === timer) timers.delete(key);
      if (closed) return;
      if (target.kind === 'failure') {
        if (failures.get(key) === target.record) target.record.ready = true;
      } else if (issuedUntil.get(key) === target.record) {
        target.record.reissueReady = true;
      }
      const current = latest.get(key);
      const fireNow = Date.now();
      const fireMono = performance.now();
      if (!current || running.has(key) || current.expiresAt <= fireNow) return;
      const issued = issuedUntil.get(key);
      if (issued !== undefined) {
        if (current.expiresAt <= issued.requestExpiresAt) return;
        const wait = remainingReissueMs(issued, fireNow, fireMono);
        if (wait > 0) {
          ensureRetryScheduled(key, wait, { kind: 'reissue', record: issued });
          return;
        }
        issuedUntil.delete(key);
      }
      const failed = failures.get(key);
      if (failed !== undefined) {
        const wait = remainingFailureMs(failed, fireNow, fireMono);
        if (wait > 0) {
          ensureRetryScheduled(key, wait, { kind: 'failure', record: failed });
          return;
        }
      }
      pending.set(key, current);
      drain();
    }, delay);
    unrefTimer(timer);
    timers.set(key, { timer, target });
  };
  const ensureRetryScheduled = (key: string, waitMs: number, target: RetryTarget) => {
    const existing = timers.get(key);
    if (existing && existing.target.kind === target.kind && existing.target.record === target.record) return;
    scheduleRetry(key, waitMs, target);
  };
  const isNonRetryableRejection = (error: unknown, code: string) =>
    (error instanceof AgentNetClientError && error.status >= 400 && error.status < 500
      && error.status !== 408 && error.status !== 429
      && !(error.status === 409 && (code === 'GRANT_CHANGED' || code === 'GRANT_EXISTS')))
    || code === 'DELEGATION_REQUEST_EXPIRED'
    || code === 'UNTRUSTED_DELEGATION_REQUEST';
  function drain() {
    while (!closed && running.size < 2 && pending.size) {
      const [key] = pending.entries().next().value!; pending.delete(key);
      const current = latest.get(key);
      if (!current || running.has(key) || current.expiresAt <= Date.now()) continue;
      const controller = new AbortController(); running.set(key, controller);
      let phase: 'authorize' | 'issue' = 'authorize';
      void Promise.resolve().then(async () => {
        if (!await authorize(current)) throw new Error('SHARING_AUTHORIZATION_DENIED');
        if (closed) throw new Error('AGENT_NET_OWNER_CHANGED'); assertCurrent();
        phase = 'issue';
        const delegation = await client.acceptDelegationRequest(current, () => {
          if (closed) throw new Error('AGENT_NET_OWNER_CHANGED'); assertCurrent();
        }, controller.signal);
        failures.delete(key);
        clearRetryTimer(key);
        setBounded(issuedUntil, key, {
          requestExpiresAt: current.expiresAt,
          issuedAt: Date.now(),
          monoIssuedAt: performance.now(),
          reissueReady: false,
        });
        onIssued(current, delegation);
        return delegation;
      }).catch(error => {
        if (closed) return;
        const code = error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'SHARING_AUTHORIZATION_FAILED';
        if (code === 'AGENT_NET_OWNER_CHANGED') return;
        const nextCount = (failures.get(key)?.count ?? 0) + 1;
        const now = Date.now();
        let waitMs: number;
        let reportNow = false;
        if (isNonRetryableRejection(error, code)) {
          waitMs = DELEGATION_APPROVER_REJECTED_BACKOFF_MS[Math.min(nextCount - 1, DELEGATION_APPROVER_REJECTED_BACKOFF_MS.length - 1)]!;
          reportNow = true;
        } else if (phase === 'authorize' && code === 'SHARING_AUTHORIZATION_DENIED') {
          if (nextCount === 1) {
            waitMs = DELEGATION_APPROVER_TRANSIENT_BACKOFF_MS[0];
          } else {
            waitMs = DELEGATION_APPROVER_REJECTED_BACKOFF_MS[Math.min(nextCount - 2, DELEGATION_APPROVER_REJECTED_BACKOFF_MS.length - 1)]!;
            reportNow = true;
          }
        } else {
          const baseWait = DELEGATION_APPROVER_TRANSIENT_BACKOFF_MS[Math.min(nextCount - 1, DELEGATION_APPROVER_TRANSIENT_BACKOFF_MS.length - 1)]!;
          const serverWait = error instanceof AgentNetClientError && error.retryAt !== undefined && Number.isFinite(error.retryAt)
            ? Math.min(Math.max(0, error.retryAt - now), DELEGATION_APPROVER_MAX_RETRY_WAIT_MS)
            : 0;
          waitMs = Math.max(baseWait, serverWait);
          reportNow = nextCount >= 2;
        }
        const failure: FailureEntry = {
          count: nextCount,
          waitMs,
          retryAt: now + waitMs,
          monoRetryAt: performance.now() + waitMs,
          ready: false,
        };
        setBounded(failures, key, failure);
        const latestNow = latest.get(key);
        if (reportNow && latestNow) onError(code, latestNow, error, phase);
        if (latestNow && latestNow.expiresAt > now) scheduleRetry(key, waitMs, { kind: 'failure', record: failure });
      }).finally(() => {
        running.delete(key);
        if (!closed) {
          const latestNow = latest.get(key);
          const issued = issuedUntil.get(key);
          const now = Date.now();
          if (latestNow && issued && latestNow.expiresAt > now && !pending.has(key) && latestNow.expiresAt > issued.requestExpiresAt) {
            const wait = remainingReissueMs(issued, now, performance.now());
            if (wait <= 0) {
              clearRetryTimer(key);
              issuedUntil.delete(key);
              pending.set(key, latestNow);
            } else {
              ensureRetryScheduled(key, wait, { kind: 'reissue', record: issued });
            }
          }
        }
        drain();
      });
    }
  }
  return {
    update(requests: DelegationRequest[]) {
      if (closed) return;
      assertCurrent();
      const now = Date.now();
      const monoNow = performance.now();
      latest.clear(); pending.clear();
      const liveKeys = new Set<string>();
      for (const request of requests.slice(0, MAX_ACCEPTED_DELEGATION_REQUESTS)) {
        if (!delegationRequestPolicyValid(request, client.certificate, now)) continue;
        const key = identity(request);
        latest.set(key, request);
        liveKeys.add(key);
        if (running.has(key)) continue;
        const issued = issuedUntil.get(key);
        if (issued !== undefined) {
          if (request.expiresAt <= issued.requestExpiresAt) {
            clearRetryTimer(key);
            continue;
          }
          const wait = remainingReissueMs(issued, now, monoNow);
          if (wait > 0) {
            ensureRetryScheduled(key, wait, { kind: 'reissue', record: issued });
            continue;
          }
          issuedUntil.delete(key);
        }
        const failed = failures.get(key);
        if (failed !== undefined) {
          const wait = remainingFailureMs(failed, now, monoNow);
          if (wait > 0) {
            ensureRetryScheduled(key, wait, { kind: 'failure', record: failed });
            continue;
          }
        }
        clearRetryTimer(key);
        pending.set(key, request);
      }
      for (const key of [...timers.keys()]) {
        if (!liveKeys.has(key)) clearRetryTimer(key);
      }
      drain();
    },
    close() {
      closed = true; latest.clear(); pending.clear(); issuedUntil.clear(); failures.clear();
      for (const entry of timers.values()) clearTimeout(entry.timer); timers.clear();
      for (const controller of running.values()) controller.abort();
    },
  };
}
function udpCredentials(value: unknown): UdpRelayCredentials | null {
  if (!value || typeof value !== 'object') return null;
  const { session, key, probe } = value as { session?: unknown; key?: unknown; probe?: unknown };
  if (typeof session !== 'string' || typeof key !== 'string') return null;
  const sessionBytes = Buffer.from(session, 'base64url'), keyBytes = Buffer.from(key, 'base64url');
  if (sessionBytes.length !== UDP_RELAY_SESSION_BYTES || keyBytes.length !== UDP_RELAY_KEY_BYTES) return null;
  return probe === true ? { session: sessionBytes, key: keyBytes, probe: true } : { session: sessionBytes, key: keyBytes };
}
export class AgentNetUplink extends EventEmitter {
  readonly kind = 'agent-net' as const;
  sent = 0;
  deviceId = '';
  devices: DeviceView[] = [];
  notifications = false;
  delegations: Delegation[] = [];
  delegationRequests: DelegationRequest[] = [];
  udp: UdpRelayCredentials | null = null;
  reconnectRequested = false;
  private receiver: ((deviceId: string, packet: Uint8Array) => void) | null = null;
  private pending: Array<[string, Uint8Array]> = [];
  private pendingBytes = 0;
  private datagramGuard?: (deviceId: string) => boolean;
  setDatagramGuard(guard: (deviceId: string) => boolean): void { this.datagramGuard = guard; }
  private queues = new Map<string, Uint8Array[]>();
  private queuedBytes = 0;
  private scheduled = false;
  private closing = false;
  readonly executorClosed?: Promise<void>;
  private rejectClose: (error: unknown) => void = () => {};
  private constructor(private readonly ws: WebSocket) {
    super();
    if (Object.getPrototypeOf(ws) === WebSocket.prototype) {
      this.executorClosed = new Promise<void>((resolve, reject) => {
        this.rejectClose = reject;
        ws.once('close', () => {
          if (ws.readyState !== WebSocket.CLOSED) reject(new Error('AGENT_NET_CLOSE_UNVERIFIED'));
          else queueMicrotask(resolve);
        });
      });
      void this.executorClosed.catch(() => {});
    }
  }
  static async open(
    url: string,
    header: string,
    verifyDirectory: (devices: DeviceView[], delegations: Delegation[], requests: DelegationRequest[]) => void,
    factory?: AgentNetClientTransport['createWebSocket'],
    onUnexpectedResponse?: (statusCode: number | undefined, headers?: Record<string, string | string[] | undefined>) => void,
    onUpgradeResponse?: (headers?: Record<string, string | string[] | undefined>) => void,
    instance?: string,
  ): Promise<AgentNetUplink> {
    const askUdp = udpCredentialsAllowed(url);
    const socketOptions = { headers: { authorization: header, ...(askUdp ? { [UDP_RELAY_HEADER]: UDP_RELAY_VERSION } : {}),
      ...(instance ? { [INSTANCE_HEADER]: instance } : {}) },
      maxPayload: MAX_CONTROL_BYTES };
    const ws = factory ? await factory(url, socketOptions) : new WebSocket(url, socketOptions);
    const uplink = new AgentNetUplink(ws);
    return new Promise((resolve, reject) => {
      const terminate = () => {
        try { ws.terminate(); } catch (error) { uplink.rejectClose(error); reject(error); }
      };
      const timer = setTimeout(() => { terminate(); reject(new Error('AGENT_NET_HANDSHAKE_TIMEOUT')); }, 10_000);
      unrefTimer(timer);
      let established = false;
      let ended: string | undefined;
      const fail = (error: Error) => {
        clearTimeout(timer);
        uplink.rejectClose(error);
        if (!established) reject(error);
        else ended ??= /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : 'AGENT_NET_UPLINK_FAILED';
        terminate();
      };
      ws.on('error', fail);
      ws.once('upgrade', (response) => {
        onUpgradeResponse?.(response?.headers as Record<string, string | string[] | undefined> | undefined);
      });
      ws.once('unexpected-response', (_request, response) => {
        onUnexpectedResponse?.(response.statusCode, response.headers as Record<string, string | string[] | undefined> | undefined);
        response.resume();
        fail(new Error('AGENT_NET_UPGRADE_' + response.statusCode));
      });
      ws.on('close', (code, reason) => {
        clearTimeout(timer); if (!established) reject(new Error('AGENT_NET_CLOSED_' + code));
        uplink.emit('close', code, reason?.toString() || undefined, ended);
      });
      ws.on('message', (raw, binary) => {
        const bytes = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
        if (binary) {
          const frame = decodeDatagrams(bytes);
          if (!frame) { fail(new Error('INVALID_DATAGRAM_FRAME')); return; }
          for (const packet of frame.datagrams) {
            if (uplink.receiver) uplink.receiver(frame.deviceId, packet);
            else if (uplink.pending.length < 512 && uplink.pendingBytes + packet.length <= 1024 * 1024) {
              uplink.pending.push([frame.deviceId, packet.slice()]); uplink.pendingBytes += packet.length;
            }
          }
          return;
        }
        try {
          const message = JSON.parse(bytes.toString('utf8')) as { type: string; deviceId: string; devices: DeviceView[]; delegations?: Delegation[]; delegationRequests?: DelegationRequest[]; protocolVersion?: number; notifications?: boolean };
          if (message.type === RECONNECT_NOTICE && established) {
            uplink.reconnectRequested = true;
            uplink.emit('reconnect');
            return;
          }
          if (!['hello', 'directory'].includes(message.type) || !Array.isArray(message.devices)) throw new Error('INVALID_CONTROL');
          if (!Array.isArray(message.delegations)) throw new Error('INVALID_CONTROL');
          const requests = message.delegationRequests ?? [];
          if (!Array.isArray(requests)) throw new Error('INVALID_CONTROL');
          verifyDirectory(message.devices, message.delegations, requests);
          uplink.devices = message.devices;
          uplink.delegations = message.delegations;
          uplink.delegationRequests = requests;
          if (message.type === 'hello') {
            if (message.protocolVersion !== 2 || established) throw new Error('INVALID_HELLO');
            uplink.deviceId = message.deviceId;
            uplink.notifications = message.notifications === true;
            uplink.udp = askUdp ? udpCredentials((message as { udp?: unknown }).udp) : null;
            established = true; clearTimeout(timer); resolve(uplink);
          } else uplink.emit('directory', message.devices);
        } catch (error) { fail(error instanceof Error ? error : new Error('INVALID_CONTROL')); }
      });
    });
  }
  send(deviceId: string, datagram: Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN || datagram.length === 0 || datagram.length > 65_000 || this.queuedBytes + datagram.length > 1024 * 1024 || this.queues.size >= 512) return;
    const existing = this.queues.get(deviceId) ?? [];
    existing.push(datagram.slice());
    this.queues.set(deviceId, existing);
    this.queuedBytes += datagram.length;
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const queues = this.queues; this.queues = new Map(); this.queuedBytes = 0;
      for (const [target, packets] of queues) {
        let batch: Uint8Array[] = []; let size = 2 + Buffer.byteLength(target);
        const flush = () => {
          if (batch.length && this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount <= 1024 * 1024
            && this.datagramGuard?.(target) !== false) {
            try { this.ws.send(encodeDatagrams(target, batch)); this.sent += batch.length; } catch { }
          }
          batch = []; size = 2 + Buffer.byteLength(target);
        };
        for (const packet of packets) { if (size + 2 + packet.length > MAX_FRAME_BYTES) flush(); batch.push(packet); size += packet.length + 2; }
        flush();
      }
    });
  }
  onDatagram(receiver: (deviceId: string, packet: Uint8Array) => void): void {
    this.receiver = receiver;
    for (const [id, packet] of this.pending) receiver(id, packet);
    this.pending = [];
    this.pendingBytes = 0;
  }
  presence(remoteControlEnabled: boolean, capabilities: string[], metadata: import('@cindy/agent-net-protocol').DeviceMetadata = {}): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'presence', remoteControlEnabled, capabilities,
      platform: metadata.platform, app: metadata.app, appVersion: metadata.appVersion, busy: metadata.busy, deviceName: metadata.deviceName,
      ...(typeof metadata.remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled: metadata.remoteDesktopEnabled } : {}) }));
  }
  close(): void {
    this.pending = [];
    this.pendingBytes = 0;
    this.queues.clear();
    this.queuedBytes = 0;
    if (this.closing) return;
    this.closing = true;
    closeWebSocketGracefully(this.ws, this.rejectClose);
  }
}
export function encryptMedia(recipientTransportKey: string, plaintext: Uint8Array): Uint8Array {
  const ephemeral = generateKeyPairSync('x25519');
  const remote = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: recipientTransportKey }, format: 'jwk' });
  const publicKey = Buffer.from(ephemeral.publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: remote });
  const nonce = randomBytes(12);
  const key = Buffer.from(hkdfSync('sha256', shared, nonce, 'cindy-agent-net/media/2', 32));
  const header = Buffer.concat([Buffer.from([2]), publicKey, nonce]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce); cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  shared.fill(0); key.fill(0);
  return Buffer.concat([header, cipher.getAuthTag(), ciphertext]);
}
export function decryptMedia(privateKey: KeyObject, packet: Uint8Array): Uint8Array {
  const bytes = Buffer.from(packet);
  if (bytes.length < 61 || bytes[0] !== 2) throw new Error('INVALID_MEDIA');
  const header = bytes.subarray(0, 45); const nonce = bytes.subarray(33, 45);
  const remote = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: bytes.subarray(1, 33).toString('base64url') }, format: 'jwk' });
  const shared = diffieHellman({ privateKey, publicKey: remote });
  const key = Buffer.from(hkdfSync('sha256', shared, nonce, 'cindy-agent-net/media/2', 32));
  const decipher = createDecipheriv('aes-256-gcm', key, nonce); decipher.setAAD(header); decipher.setAuthTag(bytes.subarray(45, 61));
  try { return Buffer.concat([decipher.update(bytes.subarray(61)), decipher.final()]); } finally { shared.fill(0); key.fill(0); }
}
