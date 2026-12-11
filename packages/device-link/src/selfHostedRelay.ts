import type { SharedTaskInvitationApp } from './sharedTaskInvitation.js';
import {
  computeRelayPairProof,
  createRelaySigningKey,
  encodeBase64Url,
  isRelayPublicKey,
  utf8Bytes,
  verifyRelayDeviceCert,
  type RelayAuthCrypto,
  type RelayDeviceCert,
  type RelaySigningKey,
} from './selfHostedRelayAuth.js';

export const RELAY_JOIN_HOST = 'relay';
export const RELAY_JOIN_PATH = '/join';
const RELAY_APPS: ReadonlySet<string> = new Set(['cindy', 'cindycn', 'cindydev']);
const MAX_LINK_LENGTH = 2048;
const JOIN_CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const PAIR_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const RELAY_SIGNATURES_FEATURE = 'device-signatures-v1';
const API_PREFIX = '/api/device-link';

export interface RelayJoinLink {
  baseUrl: string;
  code?: string;
  ownerPublicKey: string;
  pairSecret: string;
  agentNetCode?: string;
  tenantCode?: string;
  ownerAccountTag?: string;
  ownerName?: string;
  relayId?: string;
}

const V2_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const ACCOUNT_TAG_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_NAME_MAX = 64;

function ownerNameOf(value: string | null | undefined): string | null {
  const name = value?.trim();
  return name && name.length <= OWNER_NAME_MAX ? name : null;
}

export function relayAccountTag(crypto: Pick<RelayAuthCrypto, 'sha256' | 'utf8'>, accountUserId: string): string {
  const bytes = crypto.utf8?.(`cindy-relay-account/1:${accountUserId}`) ?? utf8Bytes(`cindy-relay-account/1:${accountUserId}`);
  return encodeBase64Url(crypto.sha256(bytes)).slice(0, 22);
}

export function relayPairingVerifyCode(crypto: Pick<RelayAuthCrypto, 'sha256' | 'utf8'>, pairingProof: string): string {
  const text = `cindy-relay-verify/1:${pairingProof}`;
  const digest = crypto.sha256(crypto.utf8?.(text) ?? utf8Bytes(text));
  const value = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(value % 10_000).padStart(4, '0');
}

export function isRelayLinkForOtherAccount(
  crypto: Pick<RelayAuthCrypto, 'sha256' | 'utf8'>,
  link: RelayJoinLink,
  accountUserId: string,
): boolean {
  return Boolean(link.tenantCode && link.ownerAccountTag && link.ownerAccountTag !== relayAccountTag(crypto, accountUserId));
}

export function normalizeRelayBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash || !url.hostname) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.startsWith(API_PREFIX)) return null;
  return `${url.protocol}//${url.host}${pathname}`;
}

export function buildRelayJoinLink(input: {
  baseUrl: string;
  code?: string;
  ownerPublicKey: string;
  pairSecret: string;
  app: SharedTaskInvitationApp;
  agentNetCode?: string;
  tenantCode?: string;
  ownerAccountTag?: string;
  ownerName?: string;
  relayId?: string;
}): string {
  const baseUrl = normalizeRelayBaseUrl(input.baseUrl);
  if (
    !baseUrl ||
    (input.code === undefined
      ? input.agentNetCode === undefined || !input.relayId || !UUID_PATTERN.test(input.relayId)
      : !JOIN_CODE_PATTERN.test(input.code)) ||
    !isRelayPublicKey(input.ownerPublicKey) ||
    !PAIR_SECRET_PATTERN.test(input.pairSecret) ||
    !RELAY_APPS.has(input.app)
  ) {
    throw new Error('Invalid relay join link');
  }
  const query = new URLSearchParams({ u: baseUrl, ...(input.code ? { c: input.code } : {}), o: input.ownerPublicKey, s: input.pairSecret });
  if (input.agentNetCode !== undefined) {
    if (!V2_CODE_PATTERN.test(input.agentNetCode)) throw new Error('Invalid Agent-Net join code');
    query.set('a', input.agentNetCode);
  }
  if (input.tenantCode !== undefined || input.ownerAccountTag !== undefined) {
    if (!input.tenantCode || !V2_CODE_PATTERN.test(input.tenantCode) || !input.ownerAccountTag || !ACCOUNT_TAG_PATTERN.test(input.ownerAccountTag)) {
      throw new Error('Invalid relay share code');
    }
    query.set('g', input.tenantCode);
    query.set('h', input.ownerAccountTag);
  }
  if (input.code === undefined) query.set('r', input.relayId!);
  const ownerName = ownerNameOf(input.ownerName);
  if (ownerName) query.set('n', ownerName);
  return `${input.app}://${RELAY_JOIN_HOST}${RELAY_JOIN_PATH}?${query.toString()}`;
}

export function parseRelayJoinLink(value: string): RelayJoinLink | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_LINK_LENGTH) return null;
  const match = /^(?:([a-z]+):\/\/relay|\/relay)\/join\/?\?(.*)$/i.exec(trimmed);
  if (!match) return null;
  if (match[1] && !RELAY_APPS.has(match[1].toLowerCase())) return null;
  const params = new URLSearchParams(match[2]);
  const rawBase = params.get('u');
  const code = params.get('c');
  const ownerPublicKey = params.get('o');
  const pairSecret = params.get('s');
  const agentNetCode = params.get('a');
  if (!rawBase || (code !== null && !JOIN_CODE_PATTERN.test(code))) return null;
  if (!isRelayPublicKey(ownerPublicKey) || !pairSecret || !PAIR_SECRET_PATTERN.test(pairSecret)) return null;
  if (agentNetCode !== null && !V2_CODE_PATTERN.test(agentNetCode)) return null;
  const relayId = params.get('r');
  if (code === null && (agentNetCode === null || !relayId || !UUID_PATTERN.test(relayId))) return null;
  const ownerName = ownerNameOf(params.get('n'));
  const tenantCode = params.get('g');
  const ownerAccountTag = params.get('h');
  if ((tenantCode === null) !== (ownerAccountTag === null)) return null;
  if (tenantCode !== null && (!V2_CODE_PATTERN.test(tenantCode) || !ACCOUNT_TAG_PATTERN.test(ownerAccountTag!))) return null;
  const baseUrl = normalizeRelayBaseUrl(rawBase);
  return baseUrl ? {
    baseUrl,
    ...(code ? { code } : {}),
    ownerPublicKey,
    pairSecret,
    ...(agentNetCode ? { agentNetCode } : {}),
    ...(tenantCode && ownerAccountTag ? { tenantCode, ownerAccountTag } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(code === null && relayId ? { relayId } : {}),
  } : null;
}

export interface RelayFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type RelayFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<RelayFetchResponse>;

export type RelayJoinErrorCode =
  | 'UNREACHABLE'
  | 'NOT_A_RELAY'
  | 'INCOMPATIBLE'
  | 'ACCOUNT_MISMATCH'
  | 'CODE_INVALID'
  | 'RATE_LIMITED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'OWNER_MISMATCH'
  | 'CANCELLED'
  | 'FAILED';

export class RelayJoinError extends Error {
  constructor(
    readonly code: RelayJoinErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RelayJoinError';
  }
}

export interface RelayInfo {
  relayId: string;
  name: string;
  protocolVersion: number;
  relayVersion: string;
}

export interface RelayPairRequest {
  requestId: string;
  pollToken: string;
  verifyCode: string;
}

export interface RelayPairResult {
  credential: string;
  deviceId: string;
  cert: unknown;
}

async function call(
  fetchFn: RelayFetch,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  let res: RelayFetchResponse;
  try {
    res = await fetchFn(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw new RelayJoinError('CANCELLED', 'cancelled');
    throw new RelayJoinError('UNREACHABLE', error instanceof Error ? error.message : 'request failed');
  }
  let body: Record<string, unknown> | null = null;
  try {
    const parsed = await res.json();
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  return { status: res.status, ok: res.ok, body };
}

function errorCodeOf(body: Record<string, unknown> | null): string | undefined {
  const error = body?.error as { code?: unknown } | undefined;
  return typeof error?.code === 'string' ? error.code : undefined;
}

export async function fetchRelayInfo(fetchFn: RelayFetch, baseUrl: string, signal?: AbortSignal): Promise<RelayInfo> {
  const { ok, body } = await call(fetchFn, `${baseUrl}${API_PREFIX}/relay/info`, { method: 'GET', signal });
  if (!ok || !body || typeof body.relayId !== 'string' || typeof body.name !== 'string') {
    throw new RelayJoinError('NOT_A_RELAY', 'address is not a Cindy relay');
  }
  if (
    body.protocolVersion !== 1 ||
    !Array.isArray(body.features) ||
    !body.features.includes('pairing-v1') ||
    !body.features.includes(RELAY_SIGNATURES_FEATURE)
  ) {
    throw new RelayJoinError('INCOMPATIBLE', 'relay protocol is not supported');
  }
  return {
    relayId: body.relayId,
    name: body.name,
    protocolVersion: body.protocolVersion,
    relayVersion: typeof body.relayVersion === 'string' ? body.relayVersion : '',
  };
}

export async function submitRelayPairRequest(
  fetchFn: RelayFetch,
  link: RelayJoinLink,
  device: {
    deviceId: string;
    deviceName: string;
    platform: string;
    appVersion: string;
    accountUserId: string;
    publicKey: string;
    proof: string;
  },
  signal?: AbortSignal,
): Promise<RelayPairRequest> {
  if (!link.code) throw new RelayJoinError('INCOMPATIBLE', 'this link only supports Agent-Net pairing');
  const { ok, status, body } = await call(fetchFn, `${link.baseUrl}${API_PREFIX}/relay/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: link.code, ...device, deviceName: device.deviceName.slice(0, 64) }),
    signal,
  });
  if (ok && body && typeof body.requestId === 'string' && typeof body.pollToken === 'string' && typeof body.verifyCode === 'string') {
    return { requestId: body.requestId, pollToken: body.pollToken, verifyCode: body.verifyCode };
  }
  const code = errorCodeOf(body);
  if (code === 'ACCOUNT_MISMATCH') throw new RelayJoinError('ACCOUNT_MISMATCH', 'relay belongs to another account');
  if (status === 429) throw new RelayJoinError('RATE_LIMITED', 'too many attempts');
  if (status === 403) throw new RelayJoinError('CODE_INVALID', 'join code is invalid or expired');
  throw new RelayJoinError('FAILED', `pairing request failed (${status})`);
}

export async function waitForRelayApproval(
  fetchFn: RelayFetch,
  link: RelayJoinLink,
  request: RelayPairRequest,
  options: { signal?: AbortSignal; deadlineMs?: number; now?: () => number } = {},
): Promise<RelayPairResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.deadlineMs ?? 10 * 60 * 1000);
  let failures = 0;
  while (now() < deadline) {
    if (options.signal?.aborted) throw new RelayJoinError('CANCELLED', 'cancelled');
    let result: Awaited<ReturnType<typeof call>>;
    try {
      result = await call(
        fetchFn,
        `${link.baseUrl}${API_PREFIX}/relay/pair/${encodeURIComponent(request.requestId)}?wait=20`,
        { method: 'GET', headers: { 'X-Cindy-Relay-Poll-Token': request.pollToken }, signal: options.signal },
      );
    } catch (error) {
      if (error instanceof RelayJoinError && error.code === 'UNREACHABLE' && ++failures < 5) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        continue;
      }
      throw error;
    }
    failures = 0;
    const status = result.body?.status;
    if (status === 'approved' && typeof result.body?.credential === 'string' && typeof result.body?.deviceId === 'string') {
      return { credential: result.body.credential, deviceId: result.body.deviceId, cert: result.body.cert };
    }
    if (status === 'rejected') throw new RelayJoinError('REJECTED', 'the owner rejected this device');
    if (status === 'expired') throw new RelayJoinError('EXPIRED', 'the request expired');
    if (status !== 'pending') throw new RelayJoinError('FAILED', `unexpected pairing state (${result.status})`);
  }
  throw new RelayJoinError('EXPIRED', 'timed out waiting for approval');
}

export interface RelayJoinIdentity {
  seed: string;
  publicKey: string;
  proof: string;
}

export function createRelayJoinIdentity(
  crypto: RelayAuthCrypto,
  link: RelayJoinLink,
  relayId: string,
  deviceId: string,
  presetKey?: RelaySigningKey,
): RelayJoinIdentity {
  const key = presetKey ?? createRelaySigningKey(crypto);
  return {
    seed: key.seed,
    publicKey: key.publicKey,
    proof: computeRelayPairProof(crypto, link.pairSecret, { relayId, deviceId, publicKey: key.publicKey }),
  };
}

export function acceptRelayDeviceCert(
  crypto: RelayAuthCrypto,
  link: RelayJoinLink,
  input: { relayId: string; deviceId: string; publicKey: string; cert: unknown },
): RelayDeviceCert {
  const cert = verifyRelayDeviceCert(crypto, link.ownerPublicKey, input.relayId, input.cert);
  if (!cert || cert.deviceId !== input.deviceId || cert.publicKey !== input.publicKey || cert.role !== 'member') {
    throw new RelayJoinError('OWNER_MISMATCH', 'the relay returned a certificate the owner did not issue');
  }
  return cert;
}

export async function fetchRelayCertificates(
  fetchFn: RelayFetch,
  baseUrl: string,
  credential: string,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const { ok, status, body } = await call(fetchFn, `${baseUrl}${API_PREFIX}/relay/certs`, {
    method: 'GET',
    headers: { Authorization: `CindyRelay ${credential}` },
    signal,
  });
  if (!ok || !body || !Array.isArray(body.certs)) throw new RelayJoinError('FAILED', `certificate list unavailable (${status})`);
  return body.certs;
}
