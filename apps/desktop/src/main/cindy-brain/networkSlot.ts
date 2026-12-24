import { randomUUID } from 'node:crypto';
import type { Agent } from 'node:http';
import { ghostNetworkTransportRejection } from './networkOriginPolicy.js';
import { HostNetworkConnections } from './networkConnections.js';
import { parseGithubSsoHeader } from '../git-context/githubSso.js';
import { GHOST_SAVED_CREDENTIAL_MARKER } from '../../shared/pluginAccountReuse.js';

import { sniffMediaMime, additionalMp3BytesNeeded } from '../cindy-media/sniffMediaMime.js';
import { classifyFetchNetworkFailure, fetchTimeoutFailure } from './fetchFailure.js';
import { connectionAudienceRejectionMessage, connectionTokenFailureMessage } from './connectionIdentityMessages.js';
import type { ConnectionAudienceRejection } from './connectionAudienceResolver.js';
import { ConnectionTokenError, type ConnectionTokenKind } from './connectionTokenProvider.js';
import { canUseGithubHostCredentials, canUseGitlabHostCredentials } from './GhostManager.js';
import {
  applyMcpAppsManualHeaders,
  pluginDeclaresMcpAppsUi,
  toolOpensMcpAppsPage,
  type McpAppsManualRef,
} from './mcpAppsManualHeaders.js';

import {
  GHOST_FETCH_BODY_MAX_BYTES,
  GHOST_FETCH_RAW_FILE_MAX_BYTES,
  GHOST_FETCH_INFLIGHT_LIMIT,
  GHOST_FETCH_LABEL_MAX_CHARS,
  GHOST_FETCH_MEDIA_MAX_BYTES,
  GHOST_FETCH_MEDIA_TIMEOUT_DEFAULT_MS,
  GHOST_FETCH_MEDIA_TIMEOUT_MAX_MS,
  GHOST_FETCH_METHODS,
  GHOST_FETCH_RESPONSE_MAX_BYTES,
  GHOST_FETCH_TIMEOUT_DEFAULT_MS,
  GHOST_FETCH_TIMEOUT_MAX_MS,
  GHOST_FETCH_TIMEOUT_MIN_MS,
  GHOST_FETCH_UPLOAD_FIELD_RE,
  GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE,
  GHOST_FETCH_UPLOAD_MAX_FILES,
  GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES,
  GHOST_DIR_DEPOSIT_TOKEN_RE,
  GHOST_FETCH_FILE_MAX_BYTES,
  GHOST_FETCH_FILE_NAME_MAX_CHARS,
  GHOST_FETCH_DIR_UPLOAD_FIELD_VALUE_MAX_CHARS,
  GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE,
  GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS,
  GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES,
  GHOST_MEDIA_HASH_RE,
  GHOST_SECRET_EXCHANGE_TTL_DEFAULT_S,
  ghostNetworkTargetMatches,
  ghostSecretInjections,
  ghostSecretInjectionScope,
  type GhostConnectionDecl,
  type GhostFetchMethod,
  type GhostSecretOauthDecl,
  isSafeGhostRelativePath,
  GHOST_HANDOFF_REF_RE,
  GHOST_HANDOFF_UNAVAILABLE,
  type GhostPipeFetchResult,
  type GhostPipeNetworkResult,
  type GhostSecretDecl,
  type InstalledGhost,
} from '../../shared/ghost.js';

export interface NetworkSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  onDeferredNetworkAccess?(ghost: InstalledGhost): void;
  createTransferProgress?(instanceKey: string, callId?: string): (bytes: number | undefined, total: number | undefined, message: string) => void;
  readLibraryFile?(instanceKey: string, path: string, signal: AbortSignal, rangeHeader?: string): Promise<Response>;
  readHandoffFile?(instanceKey: string, ref: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; name: string; mimeType: string } | 'changed' | null>;
  readHandoffFileRange?(
    instanceKey: string,
    ref: string,
    offset: number,
    length: number | undefined,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; name: string; mimeType: string } | 'changed' | 'range_invalid' | 'too_large' | null>;
  touchHandoffFiles?(instanceKey: string, refs: readonly string[]): Promise<void>;
  uploadFileSize?(instanceKey: string, value: string, library: boolean): Promise<number | undefined>;
  saveLibraryStream?(instanceKey: string, input: {
    path: string; source: AsyncIterable<Uint8Array>; totalBytes?: number;
    assertCurrent(): void; onProgress?(bytes: number, total?: number): void;
  }): Promise<{ ok: true; path: string; bytes: number; sha256: string; ref: string } |
    { ok: false; errorCode: string; message: string }>;
  captureRequestGuard?(instanceKey: string): () => void;
  getCallSignal?(instanceKey: string, callId: string): AbortSignal | undefined;
  isSharedGuestCall?(instanceKey: string, callId?: string): boolean;
  resolveWebSocketAgent?(url: string): Promise<Agent | undefined>;
  inFlightCallInfo?(callId: string): {
    ghostId: string;
    sessionId: string | null;
    remoteHostId: string | null | undefined;
    channel: 'session' | 'script';
    tool?: string;
  } | null;
  mcpAppsManual?(): McpAppsManualRef | null;
  readSecret(instanceKey: string, secretKey: string): string | null;
  resolveSavedCredential?(instanceKey: string, secretKey: string): { value: string; assertCurrent(): void } | null;
  readGhCliToken?: () => Promise<string | null>;
  invalidateGhCliToken?: () => void;
  readGithubAppToken?: () => Promise<string | null>;
  getLoginEmail(): string | null;
  fetchImpl(url: string, init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array;
    signal: AbortSignal;
    redirect: 'manual';
  }): Promise<Response>;
  fetchPublicImpl(url: string, init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array;
    signal: AbortSignal;
    redirect: 'manual';
  }, beforeDispatch: () => void | Promise<void>): Promise<{
    response: Response;
    release: () => Promise<void>;
  }>;
  readGhostMedia(instanceKey: string, hash: string): Promise<{
    buffer: Uint8Array;
    mimeType: string;
    ext: string;
  } | null>;
  readGhostMediaRange?(
    instanceKey: string,
    hash: string,
    offset: number,
    length: number | undefined,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; totalSize: number; mimeType: string } | 'changed' | 'range_invalid' | 'too_large' | null>;
  takeDirDeposit(instanceKey: string, token: string, callId?: string): {
    files: Array<{ relPath: string; size: number; read(): Promise<Uint8Array> }>;
    totalBytes: number;
  } | null;
  writeSaveDeposit(instanceKey: string,
    token: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<{ fileName: string } | null>;
  saveGhostMedia(params: {
    ghostId: string;
    buffer: Uint8Array;
    mimeType: string;
    label?: string;
    callId?: string;
    assertStillValid?: () => void;
  }): Promise<{ url: string; hash: string; ext: string }>;
  isSupportedMediaMime(mime: string): boolean;
  oauthTokens?: {
    getFreshAccessToken(instanceKey: string,
      secretKey: string,
      decl: GhostSecretOauthDecl,
      accountId?: string,
    ): Promise<
      | { ok: true; accessToken: string; accountId: string; reused?: true; assertCurrent?(): void }
      | {
          ok: false;
          error:
            | 'NO_CLIENT_CONFIG'
            | 'NO_ACCOUNT'
            | 'AUTH_EXPIRED'
            | 'REFRESH_FAILED'
            | 'NETWORK'
            | 'BROKER_FORBIDDEN';
          detail?: string;
        }
    >;
    invalidateAccessToken(instanceKey: string, secretKey: string, accountId: string): void;
  };
  connectionTokens?: {
    resolve(instanceKey: string): ConnectionTokenResolution | null;
    explain?(instanceKey: string): ConnectionAudienceRejection | null;
    getToken(input: ConnectionTokenInput): Promise<string>;
    invalidate(input: ConnectionTokenInput): void;
  };
  connections?: {
    hostsFor(instanceKey: string): string[] | Promise<string[]>;
    tokenFor(
      instanceKey: string,
      hostname: string,
    ):
      | { value: string; header: string; format: string; hostManaged?: boolean }
      | null
      | Promise<{ value: string; header: string; format: string; hostManaged?: boolean } | null>;
  };
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

const MAX_CALL_ID_LEN = 128;

const MAX_REQUEST_HEADERS = 16;
const MAX_HEADER_VALUE_LEN = 2048;

const MAX_REDIRECTS = 3;

const CONNECTION_RETRYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

interface ConnectionTokenResolution {
  kind?: ConnectionTokenKind;
  releaseId?: string;
  revision?: string;
  membershipId: string;
  audience: string;
  allowedHosts: readonly string[];
}

interface ConnectionTokenInput {
  membershipId: string;
  audience: string;
  kind?: ConnectionTokenKind;
  hostname?: string;
  releaseId?: string;
  revision?: string;
}

interface ConnectionInjectedKey extends ConnectionTokenInput {
  hostname: string;
}

function connectionInvalidationInput(input: ConnectionInjectedKey): ConnectionTokenInput {
  if (input.kind === undefined || input.kind === 'organization') {
    return { membershipId: input.membershipId, audience: input.audience };
  }
  return input;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade',
  'cookie', 'set-cookie', 'origin', 'referer', 'authorization',
]);

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

function parseRequestHeaders(raw: unknown): { headers: Record<string, string> } | { error: string } {
  const headers: Record<string, string> = {};
  if (raw === undefined) return { headers };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'headers 必须是对象' };
  const entries = Object.entries(raw);
  if (entries.length > MAX_REQUEST_HEADERS) return { error: `headers 过多(上限 ${MAX_REQUEST_HEADERS} 条)` };
  for (const [name, value] of entries) {
    if (!HEADER_NAME_RE.test(name)) return { error: `非法请求头名 ${JSON.stringify(name)}` };
    if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE_LEN || /[\r\n]/.test(value)) return { error: `请求头 ${JSON.stringify(name)} 的值不合法` };
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower) || lower.startsWith('sec-') || lower.startsWith('proxy-')) continue;
    headers[name] = value;
  }
  return { headers };
}

const RESPONSE_HEADER_WHITELIST = [
  'content-type', 'content-length', 'cache-control', 'etag', 'last-modified', 'retry-after',
  'range', 'upload-offset', 'tus-resumable',
  'mcp-session-id',
  'x-github-sso', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-resource',
];

function isTextualContentType(ct: string): boolean {
  const mime = normalizeMime(ct);
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml') return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;
  if (mime === 'application/x-www-form-urlencoded' || mime === 'application/javascript') return true;
  return mime === '';
}

function isProbablyUtf8Text(bytes: Uint8Array, complete: boolean): boolean {
  if (bytes.byteLength === 0) return true;
  for (const byte of bytes) {
    if (byte === 0x00 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d)) {
      return false;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: !complete });
    return true;
  } catch {
    return false;
  }
}

function allowsSniffedTextFallback(probe: Uint8Array, complete: boolean): boolean {
  return isProbablyUtf8Text(probe, complete);
}

const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'model/glb': 'model/gltf-binary',
};

function normalizeMime(ct: string): string {
  const mime = ct.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_ALIASES[mime] ?? mime;
}

const SNIFFABLE_GENERIC_MEDIA_MIMES = new Set([
  '',
  'text/plain',
  'application/octet-stream',
  'binary/octet-stream',
]);

function shouldSniffMediaMime(mime: string): boolean {
  return SNIFFABLE_GENERIC_MEDIA_MIMES.has(mime);
}

function deleteHeaderVariants(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

function hasHeaderVariant(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function stripDeclaredSecretHeaders(
  headers: Record<string, string>,
  secrets: readonly GhostSecretDecl[],
  connectionDecls: readonly GhostConnectionDecl[],
): void {
  for (const secret of secrets) {
    for (const inject of ghostSecretInjections(secret.inject)) deleteHeaderVariants(headers, inject.header);
  }
  for (const decl of connectionDecls) {
    deleteHeaderVariants(headers, decl.inject.header);
    if (decl.source === 'glab-cli') deleteHeaderVariants(headers, 'Authorization');
  }
}

interface LargeReadGate {
  thresholdBytes: number;
  tryAcquire: () => boolean;
}

async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }>;
async function readBodyCapped(
  response: Response,
  maxBytes: number,
  largeGate: LargeReadGate,
): Promise<{ bytes: Uint8Array; truncated: boolean } | { gateBusy: true }>;
async function readBodyCapped(
  response: Response,
  maxBytes: number,
  largeGate?: LargeReadGate,
): Promise<{ bytes: Uint8Array; truncated: boolean } | { gateBusy: true }> {
  const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  if (!body) {
    const raw = new Uint8Array(await response.arrayBuffer());
    if (largeGate && raw.byteLength > largeGate.thresholdBytes && !largeGate.tryAcquire()) {
      return { gateBusy: true };
    }
    return raw.byteLength > maxBytes
      ? { bytes: raw.slice(0, maxBytes), truncated: true }
      : { bytes: raw, truncated: false };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let gateAcquired = largeGate === undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!gateAcquired && largeGate && total + value.byteLength > largeGate.thresholdBytes) {
        if (!largeGate.tryAcquire()) {
          try {
            await reader.cancel();
          } catch {
          }
          return { gateBusy: true };
        }
        gateAcquired = true;
      }
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.slice(0, remaining));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (truncated) {
      try {
        await reader.cancel();
      } catch {
      }
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

const MEDIA_SNIFF_PROBE_BYTES = 4096;

type SniffableBodyResult =
  | { kind: 'media'; bytes: Uint8Array; mime: string; overLimit: boolean }
  | { kind: 'text'; bytes: Uint8Array; truncated: boolean }
  | { kind: 'unsupported' }
  | { kind: 'mediaTooLarge' }
  | { kind: 'gateBusy' };

function joinChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function inferredMediaMime(
  bytes: Uint8Array,
  isSupportedMediaMime: (mime: string) => boolean,
  declaredMime: string,
): string | null {
  const sniffed = sniffMediaMime(bytes, declaredMime);
  return sniffed && isSupportedMediaMime(sniffed) ? sniffed : null;
}

function pendingMp3Bytes(bytes: Uint8Array): number | null {
  return additionalMp3BytesNeeded(bytes);
}

async function readSniffableBody(
  response: Response,
  declaredMime: string,
  tryAcquireGate: () => boolean,
  releaseGate: () => void,
  allowTextFallback: boolean,
  isSupportedMediaMime: (mime: string) => boolean,
  expectedMedia = false,
): Promise<SniffableBodyResult> {
  const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
  if (!body) {
    if (!tryAcquireGate()) return { kind: 'gateBusy' };
    let retainGate = false;
    try {
      const raw = new Uint8Array(await response.arrayBuffer());
      const initialProbe = raw.subarray(0, MEDIA_SNIFF_PROBE_BYTES);
      const mp3BytesNeeded = pendingMp3Bytes(initialProbe);
      const probe = raw.subarray(
        0,
        Math.min(raw.byteLength, mp3BytesNeeded ?? MEDIA_SNIFF_PROBE_BYTES),
      );
      const mime = inferredMediaMime(probe, isSupportedMediaMime, declaredMime);
      if (mime) {
        retainGate = true;
        return {
          kind: 'media',
          bytes: raw.subarray(0, GHOST_FETCH_MEDIA_MAX_BYTES),
          mime,
          overLimit: raw.byteLength > GHOST_FETCH_MEDIA_MAX_BYTES,
        };
      }
      if (
        !allowTextFallback ||
        !allowsSniffedTextFallback(probe, raw.byteLength <= MEDIA_SNIFF_PROBE_BYTES)
      ) {
        return { kind: 'unsupported' };
      }
      const textBytes = raw.subarray(0, GHOST_FETCH_RESPONSE_MAX_BYTES);
      if (!isProbablyUtf8Text(textBytes, true)) return { kind: 'unsupported' };
      return {
        kind: 'text',
        bytes: textBytes,
        truncated: raw.byteLength > GHOST_FETCH_RESPONSE_MAX_BYTES,
      };
    } finally {
      if (!retainGate) releaseGate();
    }
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let kind: 'media' | 'text' | null = null;
  let mediaMime = '';
  let gateAcquired = false;
  let truncated = false;
  let retainedTotal = 0;
  let readerDone = false;
  let readerCancelled = false;

  const cancelReader = async (): Promise<void> => {
    if (readerDone || readerCancelled) return;
    readerCancelled = true;
    await reader.cancel().catch(() => {});
  };

  let undecidedCap = MEDIA_SNIFF_PROBE_BYTES;
  let pendingMp3 = false;
  const acquireGate = (): boolean => {
    if (gateAcquired) return true;
    if (!tryAcquireGate()) return false;
    gateAcquired = true;
    return true;
  };
  if (expectedMedia && !acquireGate()) {
    await cancelReader();
    return { kind: 'gateBusy' };
  }
  const classify = async (complete: boolean): Promise<'ok' | 'unsupported' | 'pending' | 'gateBusy'> => {
    const joined = joinChunks(chunks, retainedTotal);
    const sniffed = inferredMediaMime(joined, isSupportedMediaMime, declaredMime);
    if (sniffed) {
      if (!acquireGate()) return 'gateBusy';
      kind = 'media';
      mediaMime = sniffed;
      return 'ok';
    }
    const mp3BytesNeeded = pendingMp3Bytes(joined);
    if (!complete && mp3BytesNeeded !== null && mp3BytesNeeded > retainedTotal) {
      if (mp3BytesNeeded > GHOST_FETCH_MEDIA_MAX_BYTES) return 'unsupported';
      undecidedCap = mp3BytesNeeded;
      pendingMp3 = true;
      return 'pending';
    }
    const textProbe = joined.subarray(0, MEDIA_SNIFF_PROBE_BYTES);
    if (!allowTextFallback || !allowsSniffedTextFallback(textProbe, complete)) return 'unsupported';
    kind = 'text';
    if (total > LARGE_TEXT_GATE_BYTES && !acquireGate()) return 'gateBusy';
    return 'ok';
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        readerDone = true;
        if (kind === null) {
          const classified = await classify(true);
          if (classified !== 'ok') return { kind: classified === 'pending' ? 'unsupported' : classified };
        }
        break;
      }
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      const activeCap = kind === 'media'
        ? GHOST_FETCH_MEDIA_MAX_BYTES
        : kind === 'text'
          ? GHOST_FETCH_RESPONSE_MAX_BYTES
          : undecidedCap;
      if (
        kind === 'text' &&
        !gateAcquired &&
        retainedTotal + value.byteLength > LARGE_TEXT_GATE_BYTES &&
        !acquireGate()
      ) {
        await cancelReader();
        return { kind: 'gateBusy' };
      }
      let keptFromValue = 0;
      if (retainedTotal < activeCap) {
        const keep = Math.min(value.byteLength, activeCap - retainedTotal);
        if (keep > 0) {
          chunks.push(keep === value.byteLength ? value : value.slice(0, keep));
          retainedTotal += keep;
          keptFromValue = keep;
        }
      }

      if (kind === null && retainedTotal >= undecidedCap) {
        const classified = await classify(false);
        if (classified === 'pending') {
          if (!acquireGate()) {
            await cancelReader();
            return { kind: 'gateBusy' };
          }
          if (keptFromValue < value.byteLength && retainedTotal < undecidedCap) {
            const keepRemainder = Math.min(value.byteLength - keptFromValue, undecidedCap - retainedTotal);
            if (keepRemainder > 0) {
              chunks.push(value.slice(keptFromValue, keptFromValue + keepRemainder));
              retainedTotal += keepRemainder;
              keptFromValue += keepRemainder;
            }
          }
          if (retainedTotal >= undecidedCap) {
            const resolved = await classify(false);
            if (resolved !== 'ok') {
              await cancelReader();
              return { kind: resolved === 'pending' ? 'unsupported' : resolved };
            }
          }
        } else if (classified !== 'ok') {
          await cancelReader();
          return { kind: classified };
        }
        if (kind !== null) {
          const decidedCap = kind === 'media' ? GHOST_FETCH_MEDIA_MAX_BYTES : GHOST_FETCH_RESPONSE_MAX_BYTES;
          if (
            kind === 'text' &&
            !gateAcquired &&
            retainedTotal < LARGE_TEXT_GATE_BYTES &&
            retainedTotal + (value.byteLength - keptFromValue) > LARGE_TEXT_GATE_BYTES &&
            !acquireGate()
          ) {
            await cancelReader();
            return { kind: 'gateBusy' };
          }
          if (keptFromValue < value.byteLength && retainedTotal < decidedCap) {
            const keepRemainder = Math.min(value.byteLength - keptFromValue, decidedCap - retainedTotal);
            if (keepRemainder > 0) {
              chunks.push(value.slice(keptFromValue, keptFromValue + keepRemainder));
              retainedTotal += keepRemainder;
            }
          }
        }
      }
      if (kind === 'text' && total > LARGE_TEXT_GATE_BYTES && !acquireGate()) {
        await cancelReader();
        return { kind: 'gateBusy' };
      }
      const maxBytes = kind === 'media'
        ? GHOST_FETCH_MEDIA_MAX_BYTES
        : kind === 'text'
          ? GHOST_FETCH_RESPONSE_MAX_BYTES
          : pendingMp3
            ? undecidedCap
            : GHOST_FETCH_RESPONSE_MAX_BYTES;
      if (kind !== null && total > maxBytes) {
        truncated = true;
        await cancelReader();
        break;
      }
    }
  } finally {
    await cancelReader();
  }

  const maxBytes = kind === 'media' ? GHOST_FETCH_MEDIA_MAX_BYTES : GHOST_FETCH_RESPONSE_MAX_BYTES;
  const joined = joinChunks(chunks, retainedTotal);
  const bytes = joined.subarray(0, maxBytes);
  if (kind === 'media') {
    if (truncated || total > maxBytes) return { kind: 'mediaTooLarge' };
    return { kind: 'media', bytes, mime: mediaMime, overLimit: false };
  }
  if (!isProbablyUtf8Text(bytes, true)) return { kind: 'unsupported' };
  return { kind: 'text', bytes, truncated: truncated || total > maxBytes };
}

function parseTargetUrl(raw: string): { url: URL } | { error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'url 不是合法的绝对地址' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { error: '仅支持 http / https 地址' };
  if (url.username || url.password) return { error: 'url 不允许内嵌用户名/密码' };
  return { url };
}

const MEDIA_READ_GLOBAL_LIMIT = 1;

const LARGE_TEXT_GATE_BYTES = 1024 * 1024;

const SECRET_EXCHANGE_TIMEOUT_MS = 15_000;
const SECRET_EXCHANGE_RESPONSE_MAX_BYTES = 256 * 1024;
const SECRET_EXCHANGE_ERROR_SNIPPET_CHARS = 200;

function readDotPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    if (!Object.hasOwn(cur as Record<string, unknown>, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export class GhostNetworkSlot {
  private readonly inflight = new Map<string, number>();
  private readonly sharedGuestInflight = new Map<string, Set<{ assertCurrent(): void }>>();
  private readonly requests = new Map<string, Set<AbortController>>();
  private readonly connections = new HostNetworkConnections(GHOST_FETCH_INFLIGHT_LIMIT);
  private readonly generations = new Map<string, number>();
  private ownerGeneration = 0;
  private mediaReadsInflight = 0;
  private readonly exchangedTokens = new Map<
    string,
    { sourceValue: string; token: string; expiresAt: number }
  >();
  private readonly exchangeInflight = new Map<string, Promise<string>>();

  constructor(private readonly deps: NetworkSlotDeps) {}

  hasInFlightRequests(instanceKey: string): boolean {
    return (this.inflight.get(instanceKey) ?? 0) > 0 || this.connections.count(instanceKey) > 0;
  }

  hasPendingSharedGuestWorkFor(instanceKey: string): boolean {
    const inflight = this.sharedGuestInflight.get(instanceKey);
    if (inflight) {
      for (const token of [...inflight]) {
        try {
          token.assertCurrent();
          return true;
        } catch {
          inflight.delete(token);
        }
      }
      if (inflight.size === 0) this.sharedGuestInflight.delete(instanceKey);
    }
    return this.connections.hasSharedGuestConnection(instanceKey);
  }

  private trackSharedGuestInflight(instanceKey: string, assertCurrent: () => void): { assertCurrent(): void } {
    const token = { assertCurrent };
    const active = this.sharedGuestInflight.get(instanceKey) ?? new Set<{ assertCurrent(): void }>();
    active.add(token);
    this.sharedGuestInflight.set(instanceKey, active);
    return token;
  }

  private releaseSharedGuestInflight(instanceKey: string, token: { assertCurrent(): void }): void {
    const active = this.sharedGuestInflight.get(instanceKey);
    if (!active) return;
    active.delete(token);
    if (active.size === 0) this.sharedGuestInflight.delete(instanceKey);
  }

  inFlightCount(): number {
    let count = this.connections.activeExchangeCount() + this.mediaReadsInflight + this.exchangeInflight.size;
    for (const active of this.inflight.values()) count += active;
    return count;
  }

  disposeGhost(instanceKey: string): void {
    this.generations.set(instanceKey, (this.generations.get(instanceKey) ?? 0) + 1);
    this.sharedGuestInflight.delete(instanceKey);
    this.connections.disposeGhost(instanceKey);
    for (const request of this.requests.get(instanceKey) ?? []) request.abort();
  }

  async disposeAll(): Promise<void> {
    this.ownerGeneration += 1;
    this.sharedGuestInflight.clear();
    for (const requests of this.requests.values()) for (const request of requests) request.abort();
    await this.connections.disposeAll();
  }

  private captureGuard(instanceKey: string): () => void {
    const guard = this.deps.captureRequestGuard?.(instanceKey);
    const ownerGeneration = this.ownerGeneration;
    const generation = this.generations.get(instanceKey) ?? 0;
    return () => {
      guard?.();
      if (ownerGeneration !== this.ownerGeneration || generation !== (this.generations.get(instanceKey) ?? 0) || !this.deps.getGhost(instanceKey)?.enabled) throw new Error('PLUGIN_UNAVAILABLE');
    };
  }

  async handleNetworkRequest(instanceKey: string, payload: unknown): Promise<GhostPipeNetworkResult> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, errorCode: 'NETWORK_INVALID_REQUEST', message: '网络请求格式不合法' };
    const p = payload as Record<string, unknown>;
    if (p.op !== 'open') {
      if (p.op === 'close') return this.connections.handle(instanceKey, p);
      const requestCallId = typeof p.callId === 'string' && p.callId.length > 0 ? p.callId : undefined;
      const sharedGuest = this.deps.isSharedGuestCall?.(instanceKey, requestCallId) === true;
      const guestToken = sharedGuest ? this.trackSharedGuestInflight(instanceKey, this.captureGuard(instanceKey)) : null;
      try {
        return await this.connections.handle(instanceKey, p, sharedGuest);
      } finally {
        if (guestToken) this.releaseSharedGuestInflight(instanceKey, guestToken);
      }
    }
    let reserved = false;
    let guestToken: { assertCurrent(): void } | null = null;
    const releaseReservation = () => {
      if (!reserved) return;
      reserved = false;
      const left = (this.inflight.get(instanceKey) ?? 1) - 1;
      if (left <= 0) this.inflight.delete(instanceKey);
      else this.inflight.set(instanceKey, left);
    };
    try {
      if (typeof p.url !== 'string' || p.url.length > 2048) throw new Error('NETWORK_INVALID_REQUEST');
      const url = new URL(p.url);
      if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('NETWORK_INVALID_REQUEST');
      const transportError = ghostNetworkTransportRejection(url);
      if (transportError) return { ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN', message: transportError };
      const ghost = this.deps.getGhost(instanceKey);
      if (ghost?.enabled && ghost.deferredDownloadHosts?.includes(url.hostname)) {
        this.deps.onDeferredNetworkAccess?.(ghost);
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未获得联网授权；可从 BYOK 模型的插件引擎选项打开安装审阅' };
      }
      if (!ghost?.enabled || !ghost.manifest.network?.hosts.some(pattern => ghostNetworkTargetMatches(pattern, url))) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'WebSocket 来源未在 network.hosts 中声明并批准' };
      }
      const parsed = parseRequestHeaders(p.headers);
      if ('error' in parsed) return { ok: false, errorCode: 'NETWORK_INVALID_REQUEST', message: parsed.error };
      if (p.protocols !== undefined && (!Array.isArray(p.protocols) || p.protocols.length > 16 ||
          p.protocols.some(protocol => typeof protocol !== 'string' || !/^[!#$%&'*+.^_`|~A-Za-z0-9-]{1,128}$/.test(protocol)) || new Set(p.protocols).size !== p.protocols.length)) throw new Error('NETWORK_INVALID_REQUEST');
      if ((this.inflight.get(instanceKey) ?? 0) + this.connections.count(instanceKey) >= GHOST_FETCH_INFLIGHT_LIMIT) throw new Error('NETWORK_CONNECTION_LIMIT');
      this.inflight.set(instanceKey, (this.inflight.get(instanceKey) ?? 0) + 1);
      reserved = true;
      const hostGuard = this.captureGuard(instanceKey);
      const credentialGuards: Array<() => void> = [];
      const assertCurrent = () => { hostGuard(); for (const guard of credentialGuards) guard(); };
      assertCurrent();
      const requestCallId = typeof p.callId === 'string' && p.callId.length > 0 ? p.callId : undefined;
      const sharedGuest = this.deps.isSharedGuestCall?.(instanceKey, requestCallId) === true;
      if (sharedGuest) guestToken = this.trackSharedGuestInflight(instanceKey, assertCurrent);
      const inject = await this.injectSecrets(instanceKey, ghost.manifest.network.secrets ?? [], [], url,
        ghost.manifest.network.hosts, parsed.headers, undefined, credentialGuards, true);
      assertCurrent();
      if (inject.error) return { ok: false, errorCode: 'NETWORK_CREDENTIAL_UNAVAILABLE', message: inject.error };
      releaseReservation();
      const connectionId = await this.connections.openWebSocket(instanceKey, {
        url: url.toString(), headers: parsed.headers, protocols: p.protocols as string[] | undefined,
        agent: () => this.deps.resolveWebSocketAgent?.(url.toString()) ?? Promise.resolve(undefined), assertCurrent,
        sharedGuest,
      });
      return { ok: true, connectionId };
    } catch {
      return { ok: false, errorCode: 'NETWORK_CONNECTION_FAILED', message: '连接建立失败，请检查来源声明、连接状态与请求参数' };
    } finally {
      if (guestToken) this.releaseSharedGuestInflight(instanceKey, guestToken);
      releaseReservation();
    }
  }

  async handleAuthenticatedNodeFetch(instanceKey: string, payload: Record<string, unknown>,
    authorization: string, assertCurrent: () => void, signal: AbortSignal): Promise<GhostPipeFetchResult> {
    if (!/^Bearer [A-Za-z0-9._~+\/=-]{1,8192}$/.test(authorization))
      return { ok: false, message: 'NODE_AUTH_INVALID' };
    if (payload.method !== 'POST' || !payload.uploadDir || payload.upload !== undefined || payload.rawFile !== undefined || payload.body !== undefined || payload.auth !== undefined)
      return { ok: false, message: 'NODE_AUTH_UPLOAD_REQUIRED' };
    return this.handleFetchRequest(instanceKey, payload, { authorization, assertCurrent, signal });
  }

  async handleFetchRequest(instanceKey: string, payload: unknown, nodeAuth?: {
    authorization: string; assertCurrent(): void; signal: AbortSignal;
  }): Promise<GhostPipeFetchResult> {
    const p = payload as {
      url?: unknown;
      method?: unknown;
      headers?: unknown;
      body?: unknown;
      rawFile?: unknown;
      auth?: unknown;
      upload?: unknown;
      uploadDir?: unknown;
      timeoutMs?: unknown;
      as?: unknown;
      path?: unknown;
      label?: unknown;
      authAccount?: unknown;
      callId?: unknown;
      mcpAppsManual?: unknown;
    };

    if (typeof p?.url !== 'string' || p.url.length === 0 || p.url.length > 2048) {
      return { ok: false, message: 'url 必须是 1–2048 字符的字符串' };
    }
    let method: GhostFetchMethod = 'GET';
    if (p.method !== undefined) {
      if (typeof p.method !== 'string' || !(GHOST_FETCH_METHODS as readonly string[]).includes(p.method)) {
        return { ok: false, message: `method 仅支持 ${GHOST_FETCH_METHODS.join(' / ')}` };
      }
      method = p.method as GhostFetchMethod;
    }
    if (p.callId !== undefined && (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)) {
      return { ok: false, message: 'callId 不合法(1–128 字符的字符串,或不传)' };
    }
    const requestCallId = p.callId as string | undefined;
    const callId = requestCallId ?? 'unattributed';
    if (p.mcpAppsManual !== undefined && typeof p.mcpAppsManual !== 'boolean') {
      return { ok: false, message: 'mcpAppsManual 必须是布尔值(或不传)' };
    }
    let body: string | Uint8Array | undefined;
    if (p.body !== undefined) {
      if (typeof p.body !== 'string') return { ok: false, message: 'body 必须是字符串' };
      if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
        return { ok: false, message: 'body 仅在 POST / PUT / PATCH / DELETE 时允许' };
      }
      if (Buffer.byteLength(p.body, 'utf8') > GHOST_FETCH_BODY_MAX_BYTES) {
        return { ok: false, message: `body 过大(上限 ${GHOST_FETCH_BODY_MAX_BYTES} 字节)` };
      }
      body = p.body;
    }
    let asMode: 'text' | 'media' | 'file' | 'library' | 'stream' = 'text';
    if (p.as !== undefined) {
      if (p.as !== 'text' && p.as !== 'media' && p.as !== 'file' && p.as !== 'library' && p.as !== 'stream') {
        return { ok: false, message: "as 仅支持 'text' / 'media' / 'file' / 'library' / 'stream'" };
      }
      asMode = p.as;
    }
    if (nodeAuth && asMode === 'stream') return { ok: false, message: 'NODE_AUTH_STREAM_UNSUPPORTED' };
    if (asMode === 'library' && (typeof p.path !== 'string' || !isSafeGhostRelativePath(p.path))) {
      return { ok: false, errorCode: 'PATH_INVALID', message: 'Library 下载需要安全的相对 path' };
    }
    if (asMode === 'library' && !this.deps.saveLibraryStream) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未声明或宿主不支持 Library 下载' };
    }
    let saveTo: { token: string; filename?: string } | undefined;
    if (asMode === 'file') {
      const st = (p as { saveTo?: unknown }).saveTo;
      if (typeof st !== 'object' || st === null || Array.isArray(st)) {
        return { ok: false, message: "as:'file' 需要 saveTo(token 来自 args.save_deposit)" };
      }
      const sto = st as { token?: unknown; filename?: unknown };
      if (typeof sto.token !== 'string' || !GHOST_DIR_DEPOSIT_TOKEN_RE.test(sto.token)) {
        return { ok: false, message: 'saveTo.token 不是合法票据' };
      }
      if (sto.filename !== undefined) {
        if (
          typeof sto.filename !== 'string' ||
          sto.filename.length === 0 ||
          sto.filename.length > GHOST_FETCH_FILE_NAME_MAX_CHARS
        ) {
          return { ok: false, message: `saveTo.filename 必须是 1–${GHOST_FETCH_FILE_NAME_MAX_CHARS} 字符(或不传)` };
        }
      }
      saveTo = { token: sto.token, ...(sto.filename !== undefined ? { filename: sto.filename as string } : {}) };
    } else if ((p as { saveTo?: unknown }).saveTo !== undefined) {
      return { ok: false, message: "saveTo 仅在 as:'file' 时允许" };
    }
    let upload: { hashes: string[]; library: string[]; handoff: string[]; field: string; fields: Record<string, string> } | undefined;
    if (p.upload !== undefined) {
      if (typeof p.upload !== 'object' || p.upload === null || Array.isArray(p.upload)) {
        return { ok: false, message: 'upload 必须是对象({ hashes, field?, fields? })' };
      }
      const u = p.upload as { hashes?: unknown; library?: unknown; handoff?: unknown; field?: unknown; fields?: unknown };
      const sources = [u.hashes, u.library, u.handoff].filter((value) => value !== undefined).length;
      if (sources !== 1) {
        return { ok: false, message: u.handoff === undefined
          ? 'upload 必须提供 hashes 或 library 其中一项'
          : 'upload 必须提供 hashes、library 或 handoff 其中一项' };
      }
      const values = u.hashes ?? u.library ?? u.handoff;
      if (!Array.isArray(values) || values.length === 0 || values.length > GHOST_FETCH_UPLOAD_MAX_FILES) {
        return { ok: false, message: `upload.hashes 必须是 1–${GHOST_FETCH_UPLOAD_MAX_FILES} 条的数组` };
      }
      const hashes: string[] = [];
      const library: string[] = [];
      const handoff: string[] = [];
      const target = u.handoff !== undefined ? handoff : u.library === undefined ? hashes : library;
      for (const h of values) {
        if (u.handoff !== undefined && (typeof h !== 'string' || !GHOST_HANDOFF_REF_RE.test(h))) {
          return { ok: false, message: 'upload.handoff 只接受 handoff:<uuid> 交接引用' };
        }
        if (typeof h !== 'string' || (u.handoff === undefined && (u.library === undefined ? !GHOST_MEDIA_HASH_RE.test(h) : !isSafeGhostRelativePath(h)))) {
          return { ok: false, message: 'upload.hashes 含非法指纹(需 64 位十六进制)' };
        }
        if (target.includes(h)) {
          return { ok: false, message: 'upload.hashes 含重复指纹' };
        }
        target.push(h);
      }
      if (library.length && !this.deps.readLibraryFile) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未声明或宿主不支持 Library 上传' };
      }
      if (handoff.length && !this.deps.readHandoffFile) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '宿主不支持交接文件上传' };
      }
      let field = 'file';
      if (u.field !== undefined) {
        if (typeof u.field !== 'string' || !GHOST_FETCH_UPLOAD_FIELD_RE.test(u.field)) {
          return { ok: false, message: 'upload.field 必须是 1–64 位字母/数字/_/- 的字段名(或不传,缺省 "file")' };
        }
        field = u.field;
      }
      const uploadFields: Record<string, string> = {};
      if (u.fields !== undefined) {
        if (typeof u.fields !== 'object' || u.fields === null || Array.isArray(u.fields)) {
          return { ok: false, message: 'upload.fields 必须是对象(字段名 → 字符串值)' };
        }
        const entries = Object.entries(u.fields as Record<string, unknown>);
        if (entries.length > GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS) {
          return { ok: false, message: `upload.fields 过多(上限 ${GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS} 条)` };
        }
        for (const [name, value] of entries) {
          if (!GHOST_FETCH_UPLOAD_FIELD_RE.test(name)) {
            return { ok: false, message: `upload.fields 含非法字段名 ${JSON.stringify(name)}` };
          }
          if (
            typeof value !== 'string' ||
            value.length > GHOST_FETCH_DIR_UPLOAD_FIELD_VALUE_MAX_CHARS ||
            /[\r\n]/.test(value)
          ) {
            return { ok: false, message: `upload.fields 字段 ${JSON.stringify(name)} 的值不合法` };
          }
          uploadFields[name] = value;
        }
      }
      if (method !== 'POST') return { ok: false, message: 'upload 仅在 POST 时允许' };
      if (body !== undefined) return { ok: false, message: 'upload 与 body 互斥(multipart 体由主机代组)' };
      if (asMode === 'media' || asMode === 'library') {
        return { ok: false, message: asMode === 'media' ? "upload 与 as:'media' 不可同时使用(上传响应按文本形态返回)" : 'upload 与 Library 下载不能同时使用' };
      }
      upload = { hashes, library, handoff, field, fields: uploadFields };
    }
    let uploadDir:
      | { token: string; fields: Record<string, string>; fileFieldPrefix: string; fileField?: string }
      | undefined;
    if (p.uploadDir !== undefined) {
      if (typeof p.uploadDir !== 'object' || p.uploadDir === null || Array.isArray(p.uploadDir)) {
        return { ok: false, message: 'uploadDir 必须是对象({ token, fields?, fileFieldPrefix?, fileField? })' };
      }
      const d = p.uploadDir as {
        token?: unknown;
        fields?: unknown;
        fileFieldPrefix?: unknown;
        fileField?: unknown;
      };
      if (typeof d.token !== 'string' || !GHOST_DIR_DEPOSIT_TOKEN_RE.test(d.token)) {
        return { ok: false, message: 'uploadDir.token 不合法(需 ghost_call 目录过户注入的 args.dir_deposit.token)' };
      }
      const fields: Record<string, string> = {};
      if (d.fields !== undefined) {
        if (typeof d.fields !== 'object' || d.fields === null || Array.isArray(d.fields)) {
          return { ok: false, message: 'uploadDir.fields 必须是对象(字段名 → 字符串值)' };
        }
        const entries = Object.entries(d.fields as Record<string, unknown>);
        if (entries.length > GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS) {
          return { ok: false, message: `uploadDir.fields 过多(上限 ${GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS} 条)` };
        }
        for (const [name, value] of entries) {
          if (!GHOST_FETCH_UPLOAD_FIELD_RE.test(name)) {
            return { ok: false, message: `uploadDir.fields 含非法字段名 ${JSON.stringify(name)}` };
          }
          if (
            typeof value !== 'string' ||
            value.length > GHOST_FETCH_DIR_UPLOAD_FIELD_VALUE_MAX_CHARS ||
            /[\r\n]/.test(value)
          ) {
            return { ok: false, message: `uploadDir.fields 字段 ${JSON.stringify(name)} 的值不合法` };
          }
          fields[name] = value;
        }
      }
      let fileFieldPrefix = 'file-';
      if (d.fileFieldPrefix !== undefined) {
        if (typeof d.fileFieldPrefix !== 'string' || !GHOST_FETCH_UPLOAD_FIELD_RE.test(d.fileFieldPrefix)) {
          return { ok: false, message: 'uploadDir.fileFieldPrefix 必须是 1–64 位字母/数字/_/- 的前缀(或不传,缺省 "file-")' };
        }
        fileFieldPrefix = d.fileFieldPrefix;
      }
      let fileField: string | undefined;
      if (d.fileField !== undefined) {
        if (typeof d.fileField !== 'string' || !GHOST_FETCH_UPLOAD_FIELD_RE.test(d.fileField)) {
          return { ok: false, message: 'uploadDir.fileField 必须是 1–64 位字母/数字/_/- 的字段名' };
        }
        if (d.fileFieldPrefix !== undefined) {
          return { ok: false, message: 'uploadDir.fileField 与 fileFieldPrefix 互斥(单文件精确字段名 vs 多文件前缀)' };
        }
        fileField = d.fileField;
      }
      if (method !== 'POST') return { ok: false, message: 'uploadDir 仅在 POST 时允许' };
      if (body !== undefined) return { ok: false, message: 'uploadDir 与 body 互斥(multipart 体由主机代组)' };
      if (upload !== undefined) return { ok: false, message: 'uploadDir 与 upload 互斥(一单一种上传形态)' };
      if (asMode === 'media') {
        return { ok: false, message: "uploadDir 与 as:'media' 不可同时使用(上传响应按文本形态返回)" };
      }
      uploadDir = { token: d.token, fields, fileFieldPrefix, ...(fileField ? { fileField } : {}) };
    }
    let rawFile:
      | { kind: 'handoff' | 'library' | 'media'; ref: string; value: string; offset: number; length?: number }
      | undefined;
    if (p.rawFile !== undefined) {
      if (typeof p.rawFile !== 'object' || p.rawFile === null || Array.isArray(p.rawFile)) {
        return { ok: false, message: 'rawFile 必须是对象({ ref, offset?, length? })' };
      }
      const rf = p.rawFile as { ref?: unknown; offset?: unknown; length?: unknown };
      if (typeof rf.ref !== 'string' || rf.ref.length === 0) {
        return { ok: false, message: 'rawFile.ref 仅支持 handoff:<uuid> / library:<path> / cindy-media:<hash>' };
      }
      let kind: 'handoff' | 'library' | 'media';
      let value: string;
      if (GHOST_HANDOFF_REF_RE.test(rf.ref)) {
        kind = 'handoff';
        value = rf.ref;
      } else if (rf.ref.startsWith('library:') && isSafeGhostRelativePath(rf.ref.slice('library:'.length))) {
        kind = 'library';
        value = rf.ref.slice('library:'.length);
      } else if (rf.ref.startsWith('cindy-media:') && GHOST_MEDIA_HASH_RE.test(rf.ref.slice('cindy-media:'.length))) {
        kind = 'media';
        value = rf.ref.slice('cindy-media:'.length);
      } else {
        return { ok: false, message: 'rawFile.ref 仅支持 handoff:<uuid> / library:<path> / cindy-media:<hash>' };
      }
      let offset = 0;
      if (rf.offset !== undefined) {
        if (typeof rf.offset !== 'number' || !Number.isSafeInteger(rf.offset) || rf.offset < 0) {
          return { ok: false, errorCode: 'RANGE_INVALID', message: 'rawFile.offset 必须是非负整数' };
        }
        offset = rf.offset;
      }
      let length: number | undefined;
      if (rf.length !== undefined) {
        if (typeof rf.length !== 'number' || !Number.isSafeInteger(rf.length) || rf.length < 1) {
          return { ok: false, errorCode: 'RANGE_INVALID', message: 'rawFile.length 必须是正整数' };
        }
        if (rf.length > GHOST_FETCH_RAW_FILE_MAX_BYTES) {
          return {
            ok: false,
            errorCode: 'TOO_LARGE',
            limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES,
            message: `rawFile 单次请求超过上限(${GHOST_FETCH_RAW_FILE_MAX_BYTES} 字节)`,
          };
        }
        length = rf.length;
      }
      if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') {
        return { ok: false, message: 'rawFile 仅在 POST / PUT / PATCH 时允许' };
      }
      if (body !== undefined || upload !== undefined || uploadDir !== undefined) {
        return { ok: false, message: 'rawFile 与 body / upload / uploadDir 互斥' };
      }
      if (asMode === 'media' || asMode === 'library') {
        return {
          ok: false,
          message: asMode === 'media' ? "rawFile 与 as:'media' 不可同时使用" : 'rawFile 与 Library 下载不能同时使用',
        };
      }
      if (kind === 'library' && !this.deps.readLibraryFile) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未声明或宿主不支持 Library 上传' };
      }
      if (kind === 'handoff' && !this.deps.readHandoffFileRange) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '宿主不支持交接文件分段上传' };
      }
      if (kind === 'media' && !this.deps.readGhostMediaRange) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '宿主不支持媒体文件分段上传' };
      }
      rawFile = { kind, ref: rf.ref, value, offset, ...(length !== undefined ? { length } : {}) };
    }
    let authMode: 'auto' | 'none' = 'auto';
    if (p.auth !== undefined) {
      if (p.auth !== 'auto' && p.auth !== 'none') {
        return { ok: false, message: "auth 仅支持 'auto' / 'none'" };
      }
      authMode = p.auth;
    }
    let label: string | undefined;
    if (p.label !== undefined) {
      if (typeof p.label !== 'string' || p.label.trim().length === 0 || p.label.length > GHOST_FETCH_LABEL_MAX_CHARS) {
        return { ok: false, message: `label 必须是 1–${GHOST_FETCH_LABEL_MAX_CHARS} 字符的字符串(或不传)` };
      }
      label = p.label;
    }

    let authAccount: string | undefined;
    if (p.authAccount !== undefined) {
      if (typeof p.authAccount !== 'string' || p.authAccount.length === 0 || p.authAccount.length > 64) {
        return { ok: false, message: 'authAccount 必须是 1–64 字符的账号 id(或不传)' };
      }
      authAccount = p.authAccount;
    }

    const isHeavy = asMode === 'media' || asMode === 'file' || asMode === 'library' || upload !== undefined || uploadDir !== undefined || rawFile !== undefined;
    const timeoutDefault = isHeavy ? GHOST_FETCH_MEDIA_TIMEOUT_DEFAULT_MS : GHOST_FETCH_TIMEOUT_DEFAULT_MS;
    const timeoutMax = isHeavy ? GHOST_FETCH_MEDIA_TIMEOUT_MAX_MS : GHOST_FETCH_TIMEOUT_MAX_MS;
    let timeoutMs = timeoutDefault;
    if (p.timeoutMs !== undefined) {
      if (typeof p.timeoutMs !== 'number' || !Number.isFinite(p.timeoutMs)) {
        return { ok: false, message: 'timeoutMs 必须是数字' };
      }
      timeoutMs = Math.min(timeoutMax, Math.max(GHOST_FETCH_TIMEOUT_MIN_MS, p.timeoutMs));
    }

    const parsedHeaders = parseRequestHeaders(p.headers);
    if ('error' in parsedHeaders) return { ok: false, message: parsedHeaders.error };
    const requestHeaders = parsedHeaders.headers;

    const parsed = parseTargetUrl(p.url);
    if ('error' in parsed) return { ok: false, message: parsed.error };
    const url = parsed.url;
    const transportError = ghostNetworkTransportRejection(url);
    if (transportError) return { ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN', message: transportError };

    const ghost = this.deps.getGhost(instanceKey);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if ((asMode === 'library' || upload?.library.length || rawFile?.kind === 'library') && ghost.manifest.library !== true) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未声明 Library' };
    }
    if (ghost.deferredDownloadHosts?.includes(url.hostname)) {
      this.deps.onDeferredNetworkAccess?.(ghost);
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未获得联网授权；可从 BYOK 模型的插件引擎选项打开安装审阅' };
    }
    const net = ghost.manifest.network;
    const hasLiveAgentAuthorization = (): boolean => {
      const callInfo = requestCallId
        ? this.deps.inFlightCallInfo?.(requestCallId) ?? null
        : null;
      return callInfo?.ghostId === instanceKey
        && callInfo.channel === 'session'
        && callInfo.sessionId !== null
        && callInfo.remoteHostId === null;
    };
    const agentMediated = hasLiveAgentAuthorization();
    const connectionDecls = net?.connections ?? [];
    if ((!net || (net.hosts.length === 0 && connectionDecls.length === 0)) && !agentMediated) {
      return { ok: false, message: '本意识未声明域名白名单(身份卡缺 network.hosts),请意识作者更新声明' };
    }
    const declaredHosts = net?.hosts ?? [];
    const declaredSecrets = net?.secrets ?? [];
    const ghCliSecrets = declaredSecrets.filter((secret) => secret.source === 'gh-cli');
    if (ghCliSecrets.length > 0 && !canUseGithubHostCredentials(ghost)) {
      return { ok: false, message: '本插件尚未批准或安装身份待确认，已阻断 gh-cli 凭证请求' };
    }
    const glabCliConnections = connectionDecls.filter((conn) => conn.source === 'glab-cli');
    if (glabCliConnections.length > 0 && !canUseGitlabHostCredentials(ghost)) {
      return { ok: false, message: '本插件尚未批准或安装身份待确认，已阻断 glab-cli 凭证请求' };
    }
    const hostGuard = this.captureGuard(instanceKey);
    const assertPreFlightValid = () => {
      hostGuard();
      nodeAuth?.assertCurrent();
    };
    const sharedGuest = this.deps.isSharedGuestCall?.(instanceKey, requestCallId) === true;
    const guestToken = sharedGuest ? this.trackSharedGuestInflight(instanceKey, assertPreFlightValid) : null;
    try {
    let connectionHosts: readonly string[] = [];
    try {
      assertPreFlightValid();
      if (connectionDecls.length > 0) {
        connectionHosts = await (this.deps.connections?.hostsFor(instanceKey) ?? []);
        assertPreFlightValid();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `请求失败:${message}` };
    }
    const defaultTls = (target: URL) => target.protocol === 'https:' && target.port === '';
    const hostDeclared = (target: URL): boolean =>
      declaredHosts.some(pattern => ghostNetworkTargetMatches(pattern, target)) ||
      (defaultTls(target) && connectionHosts.includes(target.hostname));
    const hostAllowed = (target: URL): boolean =>
      !ghost.deferredDownloadHosts?.includes(target.hostname) &&
      (hostDeclared(target) || (defaultTls(target) && hasLiveAgentAuthorization()));
    if (nodeAuth && (!defaultTls(url) || !net || !declaredHosts.some(pattern => ghostNetworkTargetMatches(pattern, url))))
      return { ok: false, message: 'NODE_AUTH_HOST_NOT_DECLARED' };
    if (!hostAllowed(url)) {
      const declared = [...declaredHosts, ...connectionHosts];
      return {
        ok: false,
        message:
          `目标域名不在本意识的白名单内(声明:${declared.join(' / ') || '尚未添加任何连接地址'})` +
          (connectionDecls.length > 0 ? ';如是自建服务地址,请先在意识设置页添加该连接' : ''),
      };
    }
    const mcpAppsManual = nodeAuth ? null : this.selectMcpAppsManual(instanceKey, ghost, requestCallId, p.mcpAppsManual);

    const inflight = this.inflight.get(instanceKey) ?? 0;
    if (inflight + this.connections.count(instanceKey) >= GHOST_FETCH_INFLIGHT_LIMIT) {
      return { ok: false, message: `同时进行的网络请求已达上限(${GHOST_FETCH_INFLIGHT_LIMIT}),请等在途请求返回` };
    }

    this.inflight.set(instanceKey, inflight + 1);
    const controller = new AbortController();
    const requests = this.requests.get(instanceKey) ?? new Set<AbortController>();
    requests.add(controller);
    this.requests.set(instanceKey, requests);
    const abortNode = () => controller.abort();
    nodeAuth?.signal.addEventListener('abort', abortNode, { once: true });
    if (nodeAuth?.signal.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let holdingMediaGate = false;
    const progress = this.deps.createTransferProgress?.(instanceKey, requestCallId);
    const hasTransfer = !!upload || !!rawFile || asMode === 'library';
    const guardedFetchReleases: Array<() => Promise<void>> = [];
    try {
      const credentialGuards: Array<() => void> = [];
      const assertStillValid = () => { hostGuard(); nodeAuth?.assertCurrent(); for (const guard of credentialGuards) guard(); };
      assertStillValid();
      const inject0 = authMode === 'none'
        ? (() => {
            stripDeclaredSecretHeaders(requestHeaders, declaredSecrets, connectionDecls);
            return {
              error: null,
              usedExchange: false,
              oauthInjected: new Map<string, string>(),
              connectionInjected: new Map<string, ConnectionInjectedKey>(),
              ghCliToken: null,
            };
          })()
        : await this.injectSecrets(
            instanceKey, declaredSecrets, connectionDecls, url, declaredHosts, requestHeaders, authAccount, credentialGuards, asMode === 'stream',
          );
      assertStillValid();
      if (inject0.error) return { ok: false, message: inject0.error };
      let usedExchange = inject0.usedExchange;
      let ghCliInjectedToken = inject0.ghCliToken;
      const oauthInjected = new Map(inject0.oauthInjected);
      const connectionInjected = new Map(inject0.connectionInjected);
      let initialConnectionInjected = new Map(inject0.connectionInjected);
      this.deps.log?.info('ghost fetch-request start', { ghostId: instanceKey, callId, method, host: url.hostname, path: url.pathname,
        ...(upload ? { uploadFiles: upload.hashes.length + upload.library.length + upload.handoff.length } : {}),
        ...(uploadDir ? { dirUpload: true } : {}),
        ...(rawFile ? { rawFile: true } : {}),
      });

      if (upload) {
        if (this.mediaReadsInflight >= MEDIA_READ_GLOBAL_LIMIT) {
          return { ok: false, message: '媒体通道正忙(全局同时只处理一单),请稍后重试' };
        }
        this.mediaReadsInflight += 1;
        holdingMediaGate = true;
        const built = await this.buildUploadBody(instanceKey, upload, controller.signal, assertStillValid, progress);
        if ('error' in built) return { ok: false, message: built.error,
          ...(built.limitBytes !== undefined ? { errorCode: 'TOO_LARGE', limitBytes: built.limitBytes } : {}),
          ...(built.errorCode ? { errorCode: built.errorCode } : {}) };
        body = built.body;
        deleteHeaderVariants(requestHeaders, 'Content-Type');
        requestHeaders['Content-Type'] = `multipart/form-data; boundary=${built.boundary}`;
      }

      if (uploadDir) {
        if (this.mediaReadsInflight >= MEDIA_READ_GLOBAL_LIMIT) {
          return { ok: false, message: '媒体通道正忙(全局同时只处理一单),请稍后重试' };
        }
        this.mediaReadsInflight += 1;
        holdingMediaGate = true;
        const built = await this.buildDirUploadBody(instanceKey, uploadDir, nodeAuth ? requestCallId : undefined);
        if ('error' in built) return { ok: false, message: built.error };
        body = built.body;
        deleteHeaderVariants(requestHeaders, 'Content-Type');
        requestHeaders['Content-Type'] = `multipart/form-data; boundary=${built.boundary}`;
      }

      if (rawFile) {
        const built = await this.buildRawFileBody(instanceKey, rawFile, controller.signal, assertStillValid);
        if ('error' in built) return { ok: false, message: built.error,
          ...(built.limitBytes !== undefined ? { errorCode: 'TOO_LARGE', limitBytes: built.limitBytes } : {}),
          ...(built.errorCode ? { errorCode: built.errorCode } : {}) };
        body = built.body;
        if (!hasHeaderVariant(requestHeaders, 'Content-Type')) {
          requestHeaders['Content-Type'] = built.mimeType;
        }
      }

      if (upload || rawFile) progress?.(undefined, undefined, '正在上传');
      let response: Response | null = null;
      let finalUrl = url;
      const originalRequestMethod = method;
      for (let attempt = 0; attempt < (nodeAuth || authMode === 'none' ? 1 : 2); attempt++) {
        assertStillValid();
        if (attempt > 0) {
          this.invalidateExchangedTokens(instanceKey, declaredSecrets);
          for (const [secretKey, accountId] of oauthInjected) {
            this.deps.oauthTokens?.invalidateAccessToken(instanceKey, secretKey, accountId);
          }
          for (const input of connectionInjected.values()) {
            this.deps.connectionTokens?.invalidate(connectionInvalidationInput(input));
          }
          const reInject = await this.injectSecrets(
            instanceKey,
            declaredSecrets,
            connectionDecls,
            url,
            declaredHosts,
            requestHeaders,
            authAccount,
            credentialGuards,
            asMode === 'stream',
          );
          assertStillValid();
          if (reInject.error) return { ok: false, message: reInject.error };
          ghCliInjectedToken = reInject.ghCliToken;
          initialConnectionInjected = new Map(reInject.connectionInjected);
          for (const [k, v] of reInject.oauthInjected) oauthInjected.set(k, v);
          for (const [k, v] of reInject.connectionInjected) connectionInjected.set(k, v);
          this.deps.log?.info('ghost fetch-request 401 → re-auth retry', { ghostId: instanceKey, callId, host: url.hostname,
          });
        }
        let currentUrl = url;
        let currentMethod: string = method;
        let currentBody = body;
        let bodyDropped = false;
        let responseConnectionInjected = new Map(initialConnectionInjected);
        let responseGhCliToken = ghCliInjectedToken;
        let responseMethod = currentMethod;
        response = null;
        let currentConnectionInjected = initialConnectionInjected;
        let currentGhCliToken = ghCliInjectedToken;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          assertStillValid();
          const transportError = ghostNetworkTransportRejection(currentUrl);
          if (transportError) return { ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN', message: transportError };
          const hopHeaders = { ...requestHeaders };
          if (bodyDropped) deleteHeaderVariants(hopHeaders, 'Content-Type');
          if (hop > 0) {
            if (authMode === 'none') {
              stripDeclaredSecretHeaders(hopHeaders, declaredSecrets, connectionDecls);
              currentConnectionInjected = new Map();
              currentGhCliToken = null;
            } else {
              const hopInject = await this.injectSecrets(
                instanceKey,
                declaredSecrets,
                connectionDecls,
                currentUrl,
                declaredHosts,
                hopHeaders,
                authAccount,
                credentialGuards,
                asMode === 'stream',
              );
              assertStillValid();
              if (hopInject.error) return { ok: false, message: hopInject.error };
              currentConnectionInjected = hopInject.connectionInjected;
              currentGhCliToken = hopInject.ghCliToken;
              usedExchange ||= hopInject.usedExchange;
              for (const [k, v] of hopInject.oauthInjected) oauthInjected.set(k, v);
              for (const [k, v] of hopInject.connectionInjected) connectionInjected.set(k, v);
            }
          }
          if (currentConnectionInjected.size > 0) {
            let current: ConnectionTokenResolution | null = null;
            try {
              current = this.deps.connectionTokens?.resolve(instanceKey) ?? null;
            } catch {
              current = null;
            }
            const stillCurrent =
              current !== null
              && [...currentConnectionInjected.values()].every(
                (input) =>
                  input.membershipId === current.membershipId
                  && input.audience === current.audience
                  && (input.kind ?? 'organization') === (current.kind ?? 'organization')
                  && input.releaseId === current.releaseId
                  && input.revision === current.revision
                  && input.hostname === currentUrl.hostname
                  && current.allowedHosts.includes(input.hostname),
              );
            if (!stillCurrent) {
              const organizationOnly = [...currentConnectionInjected.values()]
                .every((input) => (input.kind ?? 'organization') === 'organization');
              return {
                ok: false,
                message: organizationOnly
                  ? 'Cindy 企业账号已切换，本次请求已取消，请重试'
                  : 'Cindy 账号或插件版本已变化，本次请求已取消，请重试',
              };
            }
          }
          applyMcpAppsManualHeaders(hopHeaders, mcpAppsManual && hostDeclared(currentUrl) ? mcpAppsManual : null);
          if (nodeAuth) {
            assertStillValid();
            deleteHeaderVariants(hopHeaders, 'Authorization');
            hopHeaders.Authorization = nodeAuth.authorization;
          }
          const fetchInit = {
            method: currentMethod,
            headers: hopHeaders,
            ...(currentBody !== undefined ? { body: currentBody } : {}),
            signal: controller.signal,
            redirect: 'manual' as const,
          };
          const hopHostDeclared = hostDeclared(currentUrl);
          const hopAgentMediated = !hopHostDeclared && hasLiveAgentAuthorization();
          assertStillValid();
          if (!hopHostDeclared && !hopAgentMediated) {
            return { ok: false, message: '当前 Agent 调用已结束，未声明目标不再允许访问' };
          }
          if (hopAgentMediated) {
            const guarded = await this.deps.fetchPublicImpl(
              currentUrl.toString(),
              fetchInit,
              () => {
                assertStillValid();
                if (!hasLiveAgentAuthorization()) {
                  throw new Error('当前 Agent 调用已结束，未声明目标不再允许访问');
                }
              },
            );
            guardedFetchReleases.push(guarded.release);
            response = guarded.response;
          } else {
            response = await this.deps.fetchImpl(currentUrl.toString(), fetchInit);
          }
          assertStillValid();
          responseConnectionInjected = currentConnectionInjected;
          responseGhCliToken = currentGhCliToken;
          responseMethod = currentMethod;
          finalUrl = currentUrl;
          if (![301, 302, 303, 307, 308].includes(response.status)) break;
          if (nodeAuth) { await response.body?.cancel(); return { ok: false, message: 'NODE_AUTH_REDIRECT_BLOCKED' }; }
          const location = response.headers.get('location');
          if (!location) break;
          if (hop === MAX_REDIRECTS) {
            return { ok: false, message: `重定向次数过多(上限 ${MAX_REDIRECTS} 跳)` };
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return { ok: false, message: '重定向地址不合法' };
          }
          if ((nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') || nextUrl.username || nextUrl.password) {
            return { ok: false, message: '重定向地址协议或内嵌凭证不合法，已阻断' };
          }
          if (!hostAllowed(nextUrl)) {
            return { ok: false, message: '重定向超出了本意识的域名白名单,已阻断' };
          }
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
            currentMethod = 'GET';
            currentBody = undefined;
            bodyDropped = true;
          }
          currentUrl = nextUrl;
        }
        if (!response) break;
        const parsedGithubSso =
          response.status === 403 ? parseGithubSsoHeader(response.headers.get('x-github-sso')) : null;
        const ghCliRejected =
          responseGhCliToken !== null
          && (response.status === 401 || parsedGithubSso?.kind === 'required');
        if (ghCliRejected) {
          this.deps.invalidateGhCliToken?.();
          if (
            attempt === 0
            && CONNECTION_RETRYABLE_METHODS.has(responseMethod)
            && CONNECTION_RETRYABLE_METHODS.has(originalRequestMethod)
          ) {
            const freshGhToken = (await this.deps.readGhCliToken?.().catch(() => null))?.trim() || null;
            if (freshGhToken && freshGhToken !== responseGhCliToken) {
              try {
                await (response as { body?: ReadableStream<Uint8Array> | null }).body?.cancel();
              } catch {
              }
              this.deps.log?.info('ghost fetch-request gh-cli token refreshed → retry', {
                ghostId: instanceKey,
                callId,
                status: response.status,
                host: url.hostname,
              });
              continue;
            }
          }
        }
        if (
          response.status === 401
          && responseConnectionInjected.size > 0
          && (
            !CONNECTION_RETRYABLE_METHODS.has(responseMethod)
            || !CONNECTION_RETRYABLE_METHODS.has(originalRequestMethod)
          )
        ) {
          for (const input of responseConnectionInjected.values()) {
            this.deps.connectionTokens?.invalidate(connectionInvalidationInput(input));
          }
          this.deps.log?.info('ghost fetch-request Connection 401 cache invalidated without replay', { ghostId: instanceKey, callId, method: responseMethod, host: url.hostname,
          });
          break;
        }
        if (
          response.status === 401
          && (usedExchange || oauthInjected.size > 0 || responseConnectionInjected.size > 0)
          && attempt === 0
        ) {
          try {
            await (response as { body?: ReadableStream<Uint8Array> | null }).body?.cancel();
          } catch {
          }
          continue;
        }
        break;
      }
      if (!response) return { ok: false, message: '请求未获得响应' };
      assertStillValid();
      if (upload?.handoff?.length && response.status >= 200 && response.status < 300) {
        await this.deps.touchHandoffFiles?.(instanceKey, upload.handoff).catch(() => {});
      }
      if (rawFile?.kind === 'handoff' && response.status >= 200 && response.status < 300) {
        await this.deps.touchHandoffFiles?.(instanceKey, [rawFile.ref]).catch(() => {});
      }

      const contentType = response.headers.get('content-type') ?? '';
      const responseHeaders: Record<string, string> = {};
      for (const name of RESPONSE_HEADER_WHITELIST) {
        const v = response.headers.get(name);
        if (v !== null) responseHeaders[name] = v;
      }
      if (response.status === 200 || response.status === 201) {
        const rawLocation = response.headers.get('location');
        if (rawLocation) {
          try {
            const locationUrl = new URL(rawLocation, finalUrl);
            if ((locationUrl.protocol === 'https:' || locationUrl.protocol === 'http:') &&
                !locationUrl.username && !locationUrl.password &&
                !ghostNetworkTransportRejection(locationUrl) &&
                hostAllowed(locationUrl)) {
              responseHeaders.location = locationUrl.href;
            }
          } catch {
          }
        }
      }
      if (asMode === 'stream') {
        controller.signal.throwIfAborted();
        if (!isTextualContentType(contentType) && normalizeMime(contentType) !== 'application/x-ndjson') {
          await response.body?.cancel();
          return { ok: false, message: '流式响应须为 UTF-8 文本，媒体请使用 as:media' };
        }
        const signal = requestCallId && agentMediated ? this.deps.getCallSignal?.(instanceKey, requestCallId) : undefined;
        const releases = [...guardedFetchReleases];
        const connectionId = this.connections.adoptStream(instanceKey, {
          body: response.body, signal, sharedGuest,
          assertCurrent: () => {
            assertStillValid();
            if (!this.deps.getGhost(instanceKey)?.enabled || (agentMediated && !hasLiveAgentAuthorization())) throw new Error('PLUGIN_CALL_UNAVAILABLE');
          },
          release: async () => {
            controller.abort();
            await Promise.allSettled(releases.map(release => release()));
          },
        });
        guardedFetchReleases.length = 0;
        return { ok: true, status: response.status, headers: responseHeaders, connectionId };
      }

      if (asMode === 'library' && response.status >= 200 && response.status < 300) {
        const declared = Number(response.headers.get('content-length') ?? NaN);
        const totalBytes = Number.isSafeInteger(declared) && declared >= 0 && !response.headers.has('content-encoding') ? declared : undefined;
        const reader = response.body?.getReader();
        async function* source() {
          if (!reader) return;
          while (true) {
            controller.signal.throwIfAborted();
            assertStillValid();
            const chunk = await reader.read();
            if (chunk.done) break;
            yield chunk.value;
          }
        }
        try {
          const saved = await this.deps.saveLibraryStream!(instanceKey, {
            path: p.path as string, source: source(), totalBytes,
            assertCurrent: () => { controller.signal.throwIfAborted(); assertStillValid(); },
            onProgress: (bytes, total) => progress?.(bytes, total, '正在保存文件'),
          });
          assertStillValid();
          if (!saved.ok) return saved;
          return { ok: true, status: response.status, headers: responseHeaders, library: saved };
        } finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); }
      }

      if (asMode === 'file' && saveTo && response.status >= 200 && response.status < 300) {
        const declaredLength = Number(response.headers.get('content-length') ?? Number.NaN);
        if (Number.isFinite(declaredLength) && declaredLength > GHOST_FETCH_FILE_MAX_BYTES) {
          return { ok: false, message: `文件过大(声明 ${declaredLength} 字节,上限 ${GHOST_FETCH_FILE_MAX_BYTES})` };
        }
        if (this.mediaReadsInflight >= MEDIA_READ_GLOBAL_LIMIT) {
          return { ok: false, message: '媒体通道正忙(全局同时只取一单),请稍后重试' };
        }
        this.mediaReadsInflight += 1;
        try {
          const { bytes: fileBytes, truncated: overLimit } = await readBodyCapped(response, GHOST_FETCH_FILE_MAX_BYTES);
          if (overLimit) {
            return { ok: false, message: `文件过大(上限 ${GHOST_FETCH_FILE_MAX_BYTES} 字节)——截断的文件是坏文件,整单拒` };
          }
          let suggested = saveTo.filename;
          if (!suggested) {
            const disposition = response.headers.get('content-disposition') ?? '';
            const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(disposition);
            if (m?.[1]) {
              try {
                suggested = decodeURIComponent(m[1].trim());
              } catch {
                suggested = m[1].trim();
              }
            }
          }
          if (!suggested) suggested = url.pathname.split('/').filter(Boolean).pop() ?? 'download';
          assertStillValid();
          const written = await this.deps.writeSaveDeposit(instanceKey, saveTo.token, suggested, fileBytes);
          if (!written) {
            return { ok: false, message: '落盘票据无效(过期 / 已用完 / 超预算)——请让主 agent 重新过户 save_dir' };
          }
          this.deps.log?.info('ghost fetch-request done (file)', { ghostId: instanceKey, callId, method, host: url.hostname, status: response.status,
            bytes: fileBytes.byteLength, fileName: written.fileName,
          });
          return {
            ok: true,
            status: response.status,
            headers: responseHeaders,
            file: {
              file_name: written.fileName,
              bytes: fileBytes.byteLength,
              mime_type: normalizeMime(contentType) || 'application/octet-stream',
            },
          };
        } finally {
          this.mediaReadsInflight -= 1;
        }
      }

      if (asMode === 'media' && response.status >= 200 && response.status < 300) {
        const declaredMime = normalizeMime(contentType);
        const sniffGeneric = shouldSniffMediaMime(declaredMime);
        if (this.deps.isSupportedMediaMime(declaredMime) || sniffGeneric) {
          const declaredLength = Number(response.headers.get('content-length') ?? Number.NaN);
          if (
            Number.isFinite(declaredLength) &&
            declaredLength > GHOST_FETCH_MEDIA_MAX_BYTES
          ) {
            return { ok: false, message: `媒体过大(声明 ${declaredLength} 字节,上限 ${GHOST_FETCH_MEDIA_MAX_BYTES})` };
          }
          const sniffed = await readSniffableBody(
            response,
            declaredMime,
            () => {
              if (holdingMediaGate) return true;
              if (this.mediaReadsInflight >= MEDIA_READ_GLOBAL_LIMIT) return false;
              this.mediaReadsInflight += 1;
              holdingMediaGate = true;
              return true;
            },
            () => {
              if (!holdingMediaGate) return;
              this.mediaReadsInflight -= 1;
              holdingMediaGate = false;
            },
            sniffGeneric,
            this.deps.isSupportedMediaMime,
            !sniffGeneric,
          );
          if (sniffed.kind === 'gateBusy') {
            return { ok: false, message: '媒体/大响应通道正忙(全局同时只处理一单),请稍后重试' };
          }
          if (sniffed.kind === 'unsupported') {
            return { ok: false, message: `该媒体类型不受总仓支持(${declaredMime || 'unknown'}),无法取回` };
          }
          if (sniffed.kind === 'mediaTooLarge') {
            return { ok: false, message: `媒体过大(上限 ${GHOST_FETCH_MEDIA_MAX_BYTES} 字节)——截断的媒体是坏文件,整单拒` };
          }
          if (sniffed.kind === 'text') {
            const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(sniffed.bytes);
            this.deps.log?.info('ghost fetch-request done', { ghostId: instanceKey, callId, method, host: url.hostname, status: response.status,
              bytes: sniffed.bytes.byteLength, mediaSniffMiss: true,
              ...(sniffed.truncated ? { truncated: true } : {}),
            });
            return {
              ok: true,
              status: response.status,
              headers: responseHeaders,
              body: bodyText,
              ...(sniffed.truncated ? { truncated: true } : {}),
            };
          }
          if (sniffed.overLimit) {
            return { ok: false, message: `媒体过大(上限 ${GHOST_FETCH_MEDIA_MAX_BYTES} 字节)——截断的媒体是坏文件,整单拒` };
          }
          assertStillValid();
          const saved = await this.deps.saveGhostMedia({ ghostId: instanceKey,
            buffer: sniffed.bytes,
            mimeType: sniffed.mime,
            ...(label !== undefined ? { label } : {}),
            ...(callId !== 'unattributed' ? { callId } : {}),
            assertStillValid,
          });
          this.deps.log?.info('ghost fetch-request done (media)', { ghostId: instanceKey, callId, method, host: url.hostname, status: response.status,
            bytes: sniffed.bytes.byteLength, hash: saved.hash, mime: sniffed.mime,
            ...(sniffGeneric ? { recoveredBySniff: true } : {}),
            declaredMime,
          });
          return {
            ok: true,
            status: response.status,
            headers: responseHeaders,
            media: { ...saved, bytes: sniffed.bytes.byteLength },
          };
        }
        if (!isTextualContentType(contentType)) {
          return { ok: false, message: `该媒体类型不受总仓支持(${declaredMime || 'unknown'}),无法取回` };
        }
      }

      if (!isTextualContentType(contentType)) {
        return {
          ok: false,
          message: `响应不是文本类型(${normalizeMime(contentType)})——媒体内容请用 as:'media' 落总仓取件`,
        };
      }
      const textRead = await readBodyCapped(response, GHOST_FETCH_RESPONSE_MAX_BYTES, {
        thresholdBytes: LARGE_TEXT_GATE_BYTES,
        tryAcquire: () => {
          if (holdingMediaGate) return true;
          if (this.mediaReadsInflight >= MEDIA_READ_GLOBAL_LIMIT) return false;
          this.mediaReadsInflight += 1;
          holdingMediaGate = true;
          return true;
        },
      });
      if ('gateBusy' in textRead) {
        return { ok: false, message: '文本响应超过 1MB 且大响应通道正忙(全局同时只读一单),请稍后重试' };
      }
      const { bytes: rawBytes, truncated } = textRead;
      assertStillValid();
      const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
      this.deps.log?.info('ghost fetch-request done', { ghostId: instanceKey, callId, method, host: url.hostname, status: response.status,
        bytes: rawBytes.byteLength, ...(truncated ? { truncated } : {}),
      });
      return {
        ok: true,
        status: response.status,
        headers: responseHeaders,
        body: bodyText,
        ...(truncated ? { truncated } : {}),
      };
    } catch (err) {
      const aborted = controller.signal.aborted;
      const network = nodeAuth ? null : aborted ? fetchTimeoutFailure(timeoutMs) : classifyFetchNetworkFailure(err);
      const message = nodeAuth ? (aborted ? 'NODE_AUTH_REQUEST_ABORTED' : 'NODE_AUTH_REQUEST_FAILED')
        : network ? network.reason
        : err instanceof Error ? err.message : String(err);
      this.deps.log?.warn('ghost fetch-request failed', { ghostId: instanceKey, callId, method, host: url.hostname, aborted, error: message,
        ...(network ? { errorCode: network.errorCode, ...(network.causeCode ? { causeCode: network.causeCode } : {}) } : {}),
      });
      return { ok: false, message: `请求失败:${message}`, ...(network ? { errorCode: network.errorCode } : {}) };
    } finally {
      requests.delete(controller);
      if (requests.size === 0) this.requests.delete(instanceKey);
      if (hasTransfer) progress?.(undefined, undefined, '文件处理结束');
      nodeAuth?.signal.removeEventListener('abort', abortNode);
      clearTimeout(timer);
      await Promise.allSettled(guardedFetchReleases.map((release) => release()));
      if (holdingMediaGate) this.mediaReadsInflight -= 1;
      const left = (this.inflight.get(instanceKey) ?? 1) - 1;
      if (left <= 0) this.inflight.delete(instanceKey);
      else this.inflight.set(instanceKey, left);
    }
    } finally {
      if (guestToken) this.releaseSharedGuestInflight(instanceKey, guestToken);
    }
  }

  private selectMcpAppsManual(
    instanceKey: string,
    ghost: InstalledGhost,
    callId: string | undefined,
    option: boolean | undefined,
  ): McpAppsManualRef | null {
    if (option === false) return null;
    if (option !== true) {
      if (!callId || !pluginDeclaresMcpAppsUi(ghost.manifest)) return null;
      const call = this.deps.inFlightCallInfo?.(callId) ?? null;
      if (call?.ghostId !== instanceKey || !toolOpensMcpAppsPage(ghost.manifest, call.tool)) return null;
    }
    try {
      return this.deps.mcpAppsManual?.() ?? null;
    } catch {
      return null;
    }
  }

  private async injectSecrets(instanceKey: string,
    secrets: readonly GhostSecretDecl[],
    connectionDecls: readonly GhostConnectionDecl[],
    target: URL,
    allHosts: readonly string[],
    headers: Record<string, string>,
    authAccount?: string,
    credentialGuards: Array<() => void> = [],
    retainDirectCredential = false,
  ): Promise<{
    error: string | null;
    usedExchange: boolean;
    oauthInjected: Map<string, string>;
    connectionInjected: Map<string, ConnectionInjectedKey>;
    ghCliToken: string | null;
  }> {
    const hostname = target.hostname;
    const defaultTls = target.protocol === 'https:' && target.port === '';
    stripDeclaredSecretHeaders(headers, secrets, connectionDecls);
    let usedExchange = false;
    let ghCliToken: string | null = null;
    const oauthInjected = new Map<string, string>();
    const connectionInjected = new Map<string, ConnectionInjectedKey>();
    for (const secret of secrets) {
      const injections = ghostSecretInjections(secret.inject).filter(inject =>
        ghostSecretInjectionScope(inject, allHosts).some(pattern => ghostNetworkTargetMatches(pattern, target)));
      if (injections.length === 0) continue;
      if (!defaultTls && secret.source !== undefined && secret.source !== 'user') continue;
      if (target.protocol !== 'https:' && target.protocol !== 'wss:') {
        return { error: '凭证仅允许通过 HTTPS/WSS 注入，明文来源不提供托管凭证', usedExchange, oauthInjected, connectionInjected, ghCliToken };
      }
      const resolved = await this.resolveSecretValue(instanceKey, secret, hostname, authAccount, retainDirectCredential);
      if ('error' in resolved) {
        return { error: resolved.error, usedExchange, oauthInjected, connectionInjected, ghCliToken };
      }
      if (resolved.assertCurrent) { resolved.assertCurrent(); credentialGuards.push(resolved.assertCurrent); }
      if (secret.exchange !== undefined) usedExchange = true;
      if (resolved.ghCliToken !== undefined) ghCliToken = resolved.ghCliToken;
      if (resolved.oauthAccountId !== undefined) oauthInjected.set(secret.key, resolved.oauthAccountId);
      if (resolved.connectionTokenKey !== undefined) {
        connectionInjected.set(secret.key, resolved.connectionTokenKey);
      }
      for (const inject of injections) headers[inject.header] = inject.format.replace('{value}', () => resolved.value);
    }
    const connections = this.deps.connections;
    if (defaultTls && connectionDecls.length > 0 && connections) {
      const connHosts = await connections.hostsFor(instanceKey);
      if (connHosts.includes(hostname)) {
        const tok = await connections.tokenFor(instanceKey, hostname);
        if (!tok) {
          return {
            error: `连接地址 ${hostname} 的凭证读取失败——请到主界面侧边栏「插件」的本插件详情页重新添加该连接`,
            usedExchange,
            oauthInjected,
            connectionInjected,
            ghCliToken,
          };
        }
        deleteHeaderVariants(headers, tok.header);
        headers[tok.header] = tok.format.replace('{value}', () => tok.value);
        if (retainDirectCredential && !tok.hostManaged) {
          const { value, header, format } = tok;
          credentialGuards.push(() => {
            const current = connections.tokenFor(instanceKey, hostname);
            if (!current || current instanceof Promise || current.hostManaged || current.value !== value || current.header !== header || current.format !== format) {
              throw new Error('CREDENTIAL_CHANGED');
            }
          });
        }
      }
    }
    return { error: null, usedExchange, oauthInjected, connectionInjected, ghCliToken };
  }

  private async resolveSecretValue(instanceKey: string,
    secret: GhostSecretDecl,
    hostname: string,
    authAccount?: string,
    retainDirectCredential = false,
  ): Promise<
    | {
        value: string;
        oauthAccountId?: string;
        assertCurrent?(): void;
        connectionTokenKey?: ConnectionInjectedKey;
        ghCliToken?: string;
      }
    | { error: string }
  > {
    if (secret.source === 'gh-cli') {
      let ghToken: string | null = null;
      try {
        ghToken = (await this.deps.readGhCliToken?.()) ?? null;
      } catch (error) {
        this.deps.log?.warn('ghost gh-cli credential source failed', { ghostId: instanceKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (ghToken && ghToken.trim().length > 0) {
        const trimmed = ghToken.trim();
        return { value: trimmed, ghCliToken: trimmed };
      }
      let appAuthFailed = false;
      if (hostname === 'api.github.com') {
        try {
          const appToken = await this.deps.readGithubAppToken?.();
          if (appToken) return { value: appToken };
        } catch {
          appAuthFailed = true;
        }
      }
      const fallback = this.deps.readSecret(instanceKey, secret.key);
      if (fallback && fallback.length > 0) return { value: fallback, assertCurrent: retainDirectCredential ? () => {
        if (this.deps.readSecret(instanceKey, secret.key) !== fallback) throw new Error('CREDENTIAL_CHANGED');
      } : undefined };
      if (appAuthFailed) {
        return { error: 'GitHub 授权暂时不可用，请在 GitHub 插件详情页检查连接状态' };
      }
      return {
        error: `凭证「${secret.label}」不可用；请在 GitHub 插件详情页连接账号，也可运行 gh auth login 或配置备用 Personal Access Token`,
      };
    }
    if (secret.source === 'oidc-token') {
      const manager = this.deps.connectionTokens;
      if (!manager) {
        return { error: 'Cindy 企业身份通道未就绪，请升级应用或反馈' };
      }
      let resolution: ConnectionTokenResolution | null;
      try {
        resolution = manager.resolve(instanceKey);
      } catch {
        this.deps.log?.warn('ghost Connection audience resolver unavailable', { ghostId: instanceKey});
        return { error: 'Cindy 企业身份暂时不可用，请稍后重试或反馈' };
      }
      if (!resolution) {
        this.deps.log?.warn('ghost Connection audience resolution returned no result', { ghostId: instanceKey,
          host: hostname,
        });
        let rejection: ConnectionAudienceRejection = 'organization';
        try {
          rejection = manager.explain?.(instanceKey) ?? 'organization';
        } catch {
          rejection = 'organization';
        }
        return { error: connectionAudienceRejectionMessage(rejection) };
      }
      const tokenKind = resolution.kind ?? 'organization';
      if (!resolution.allowedHosts.includes(hostname)) {
        this.deps.log?.warn('ghost Connection audience host rejected', { ghostId: instanceKey,
          host: hostname,
        });
        return { error: tokenKind === 'organization' ? '当前 Cindy 企业身份不可用于此服务地址' : '当前 Cindy 身份不可用于此服务地址' };
      }
      const tokenInput: ConnectionTokenInput = {
        membershipId: resolution.membershipId,
        audience: resolution.audience,
        ...(tokenKind !== 'organization'
          ? {
              kind: tokenKind,
              hostname,
              ...(resolution.releaseId !== undefined ? { releaseId: resolution.releaseId } : {}),
              ...(resolution.revision !== undefined ? { revision: resolution.revision } : {}),
            }
          : {}),
      };
      try {
        const token = await manager.getToken(tokenInput);
        return {
          value: token,
          connectionTokenKey: { ...tokenInput, hostname },
          assertCurrent: retainDirectCredential ? () => {
            const current = manager.resolve(instanceKey);
            if (!current || current.membershipId !== tokenInput.membershipId || current.audience !== tokenInput.audience ||
                (current.kind ?? 'organization') !== tokenKind || current.releaseId !== resolution.releaseId || current.revision !== resolution.revision ||
                !current.allowedHosts.includes(hostname)) throw new Error('CREDENTIAL_CHANGED');
          } : undefined,
        };
      } catch (error) {
        if (!(error instanceof ConnectionTokenError && error.cached)) {
          this.deps.log?.warn('ghost Connection token issuance failed', { ghostId: instanceKey,
            host: hostname,
            kind: tokenKind,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return { error: connectionTokenFailureMessage(tokenKind, error) };
      }
    }
    if (secret.source === 'oauth') {
      if (!secret.oauth) {
        return { error: `凭证「${secret.label}」声明损坏(缺 oauth 详单),请意识作者修复` };
      }
      const mgr = this.deps.oauthTokens;
      if (!mgr) {
        return { error: 'OAuth 凭证通道未就绪(主机未接线),请升级应用或反馈' };
      }
      const result = await mgr.getFreshAccessToken(instanceKey, secret.key, secret.oauth, authAccount);
      if (!result.ok) {
        switch (result.error) {
          case 'NO_CLIENT_CONFIG':
            return { error: `凭证「${secret.label}」尚未配置——请到主界面侧边栏「插件」的本插件详情页填入 OAuth 客户端凭证并连接账号` };
          case 'NO_ACCOUNT':
            return { error: `凭证「${secret.label}」尚未连接账号(或指定的账号不存在)——请到主界面侧边栏「插件」的本插件详情页点「连接账号」完成授权` };
          case 'AUTH_EXPIRED':
            return { error: `凭证「${secret.label}」的账号授权已失效——请到主界面侧边栏「插件」的本插件详情页重新连接该账号` };
          case 'BROKER_FORBIDDEN':
            return { error: `凭证「${secret.label}」当前身份无权使用授权 broker` };
          case 'NETWORK':
            return { error: `凭证「${secret.label}」刷新令牌时网络失败,请稍后重试` };
          default:
            return { error: `凭证「${secret.label}」刷新令牌失败${result.detail ? `:${result.detail}` : ''},请稍后重试` };
        }
      }
      return { value: result.accessToken, oauthAccountId: result.accountId,
        assertCurrent: retainDirectCredential || result.reused ? result.assertCurrent : undefined };
    }
    let raw: string;
    let assertCurrent: (() => void) | undefined;
    if (secret.source === 'login-email') {
      const resolved = this.resolveLoginEmail(secret);
      if ('error' in resolved) return resolved;
      raw = resolved.value;
      if (retainDirectCredential) assertCurrent = () => {
        const current = this.resolveLoginEmail(secret);
        if ('error' in current || current.value !== raw) throw new Error('CREDENTIAL_CHANGED');
      };
    } else {
      const stored = this.deps.readSecret(instanceKey, secret.key);
      if (stored === null || stored.length === 0) {
        return { error: `凭证「${secret.label}」尚未配置——请到主界面侧边栏「插件」的本插件详情页填入后再试` };
      }
      if (stored === GHOST_SAVED_CREDENTIAL_MARKER) {
        const reused = this.deps.resolveSavedCredential?.(instanceKey, secret.key);
        if (!reused) return { error: 'CREDENTIAL_REFERENCE_UNAVAILABLE' };
        raw = reused.value;
        assertCurrent = reused.assertCurrent;
        assertCurrent();
      } else {
        raw = stored;
        if (retainDirectCredential) assertCurrent = () => {
          if (this.deps.readSecret(instanceKey, secret.key) !== stored) throw new Error('CREDENTIAL_CHANGED');
        };
      }
    }
    if (secret.exchange === undefined) return { value: raw, assertCurrent };
    const cacheKey = `${instanceKey}\u0000${secret.key}`;
    const cached = this.exchangedTokens.get(cacheKey);
    if (cached && cached.sourceValue === raw && Date.now() < cached.expiresAt) {
      return { value: cached.token, assertCurrent };
    }
    let inflightExchange = this.exchangeInflight.get(cacheKey);
    if (!inflightExchange) {
      inflightExchange = this.performExchange(instanceKey, secret, raw, cacheKey).finally(() => {
        this.exchangeInflight.delete(cacheKey);
      });
      this.exchangeInflight.set(cacheKey, inflightExchange);
    }
    try {
      return { value: await inflightExchange, assertCurrent };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async performExchange(instanceKey: string,
    secret: GhostSecretDecl,
    raw: string,
    cacheKey: string,
  ): Promise<string> {
    const ex = secret.exchange;
    if (ex === undefined) throw new Error('内部错误:无 exchange 声明');
    const contentType = ex.contentType ?? 'application/json';
    const escaped =
      contentType === 'application/json'
        ? JSON.stringify(raw).slice(1, -1)
        : encodeURIComponent(raw);
    const exchangeBody = ex.bodyFormat.replace('{value}', () => escaped);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SECRET_EXCHANGE_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await this.deps.fetchImpl(ex.url, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: exchangeBody,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`凭证「${secret.label}」换取令牌失败:交换端点返回重定向,已阻断`);
      }
      if (response.status < 200 || response.status >= 300) {
        const { bytes } = await readBodyCapped(response, SECRET_EXCHANGE_RESPONSE_MAX_BYTES);
        const snippet = new TextDecoder('utf-8', { fatal: false })
          .decode(bytes)
          .slice(0, SECRET_EXCHANGE_ERROR_SNIPPET_CHARS);
        throw new Error(
          `凭证「${secret.label}」换取令牌失败:HTTP ${response.status}${snippet ? ` - ${snippet}` : ''}`,
        );
      }
      const { bytes } = await readBodyCapped(response, SECRET_EXCHANGE_RESPONSE_MAX_BYTES);
      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
      } catch {
        throw new Error(`凭证「${secret.label}」换取令牌失败:交换响应不是合法 JSON`);
      }
      const token = readDotPath(parsedBody, ex.tokenPath);
      if (typeof token !== 'string' || token.length === 0) {
        throw new Error(
          `凭证「${secret.label}」换取令牌失败:响应里没找到令牌(tokenPath: ${ex.tokenPath})`,
        );
      }
      const ttlMs = (ex.ttlSeconds ?? GHOST_SECRET_EXCHANGE_TTL_DEFAULT_S) * 1000;
      this.exchangedTokens.set(cacheKey, {
        sourceValue: raw,
        token,
        expiresAt: Date.now() + ttlMs,
      });
      this.deps.log?.info('ghost secret exchange done', { ghostId: instanceKey, secretKey: secret.key, host: new URL(ex.url).hostname,
      });
      return token;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`凭证「${secret.label}」换取令牌超时(${SECRET_EXCHANGE_TIMEOUT_MS}ms)`);
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private resolveLoginEmail(secret: GhostSecretDecl): { value: string } | { error: string } {
    const email = this.deps.getLoginEmail();
    if (email === null || email.trim().length === 0) {
      return {
        error:
          `凭证「${secret.label}」取自登录邮箱,但当前登录态没有邮箱——` +
          '请到 设置 → 通用 退出登录后重新登录(授权页勾选邮箱权限)再试',
      };
    }
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      this.deps.log?.warn('ghost login-email secret rejected: malformed email in auth state', {
        secretKey: secret.key,
      });
      return { error: `凭证「${secret.label}」取自登录邮箱,但登录态里的邮箱形态不合法——请退出登录后重新登录再试` };
    }
    return { value: trimmed };
  }

  private invalidateExchangedTokens(instanceKey: string, secrets: readonly GhostSecretDecl[]): void {
    for (const secret of secrets) {
      if (secret.exchange === undefined) continue;
      this.exchangedTokens.delete(`${instanceKey}\u0000${secret.key}`);
    }
  }

  private async buildUploadBody(instanceKey: string,
    upload: { hashes: string[]; library: string[]; handoff?: string[]; field: string; fields?: Record<string, string> },
    signal: AbortSignal, assertCurrent: () => void,
    progress?: (bytes: number | undefined, total: number | undefined, message: string) => void,
  ): Promise<{ body: Uint8Array; boundary: string } | { error: string; limitBytes?: number; errorCode?: string }> {
    const boundary = `----cindy-ghost-${randomUUID()}`;
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const fileParts: Uint8Array[] = [];
    const entries = [...upload.hashes.map(value => ({ value, library: false })), ...upload.library.map(value => ({ value, library: true }))];
    const handoffs = new Map<string, { buffer: Buffer; name: string; mimeType: string }>();
    let handoffBytes = 0;
    for (const ref of upload.handoff ?? []) {
      const copy = await this.deps.readHandoffFile!(instanceKey, ref, signal);
      assertCurrent(); signal.throwIfAborted();
      if (!copy) return { error: '交接文件已过期或已被删除,请让用户重新发送', errorCode: GHOST_HANDOFF_UNAVAILABLE };
      if (copy === 'changed') return { error: '交接文件在交出后被改动,已拒绝上传,请让用户重新发送', errorCode: GHOST_HANDOFF_UNAVAILABLE };
      handoffBytes += copy.bytes.byteLength;
      if (handoffBytes > GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES) return { error: '上传文件超出总量上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES };
      const buffer = Buffer.from(copy.bytes.buffer, copy.bytes.byteOffset, copy.bytes.byteLength);
      handoffs.set(ref, { buffer, name: copy.name, mimeType: copy.mimeType });
      entries.push({ value: ref, library: false });
    }
    let expectedTotal: number | undefined = 0;
    for (const entry of entries) {
      const handoffCopy = handoffs.get(entry.value);
      if (handoffCopy) { expectedTotal = (expectedTotal ?? 0) + handoffCopy.buffer.byteLength; continue; }
      const size = await this.deps.uploadFileSize?.(instanceKey, entry.value, entry.library);
      assertCurrent(); signal.throwIfAborted();
      if (size === undefined) { expectedTotal = undefined; break; }
      if (size > GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE) return { error: '上传文件超出单件上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE };
      expectedTotal += size;
      if (expectedTotal > GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES) return { error: '上传文件超出总量上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES };
    }
    const reportRead = (bytes: number) => progress?.(bytes, expectedTotal !== undefined && bytes <= expectedTotal ? expectedTotal : undefined, '正在读取文件');
    for (const entry of entries) {
      assertCurrent(); signal.throwIfAborted();
      const hash = entry.value;
      let media;
      if (entry.library) {
        const response = await this.deps.readLibraryFile!(instanceKey, hash, signal);
        if (!response.ok) return { error: 'Library 文件不可用' };
        const reader = response.body?.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        try {
          const declared = Number(response.headers.get('content-length'));
          if (declared > GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE) return { error: '上传文件超出单件上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE };
          if (total + declared > GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES) return { error: '上传文件超出总量上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES };
          while (reader) {
            const chunk = await reader.read();
            assertCurrent(); signal.throwIfAborted();
            if (chunk.done) break;
            size += chunk.value.byteLength;
            if (size > GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE) return { error: '上传文件超出单件上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE };
            if (total + size > GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES) return { error: '上传文件超出总量上限', limitBytes: GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES };
            parts.push(chunk.value);
            reportRead(total + size);
          }
        } finally { await reader?.cancel().catch(() => {}); reader?.releaseLock(); }
        media = { buffer: Buffer.concat(parts), ext: '', mimeType: normalizeMime(response.headers.get('content-type') ?? '') || 'application/octet-stream' };
      } else media = handoffs.get(hash) ? { ...handoffs.get(hash)!, ext: '' } : await this.deps.readGhostMedia(instanceKey, hash);
      assertCurrent(); signal.throwIfAborted();
      if (!media) {
        return { error: `媒体不存在或不属于本意识(${hash.slice(0, 8)}…)——只能上传自己名下/用户过户的总仓媒体` };
      }
      if (media.buffer.byteLength > GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE) {
        return { error: `上传文件过大(${media.buffer.byteLength} 字节,单文件上限 ${GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE})`, limitBytes: GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE };
      }
      total += media.buffer.byteLength;
      if (total > GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES) {
        return { error: `上传总量超上限(${GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES} 字节)`, limitBytes: GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES };
      }
      reportRead(total);
      const handoffName = handoffs.get(hash)?.name;
      const filename = handoffName !== undefined
        ? handoffName.replace(/[^a-zA-Z0-9_.-]/g, '_')
        : entry.library ? (hash.split('/').pop() ?? 'file').replace(/[^a-zA-Z0-9_.-]/g, '_') : `${hash.slice(0, 16)}${media.ext}`;
      const utf8Name = handoffName !== undefined && filename !== handoffName
        ? `; filename*=UTF-8''${encodeURIComponent(handoffName).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}` : '';
      fileParts.push(
        encoder.encode(
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${upload.field}"; filename="${filename}"${utf8Name}\r\n` +
          `Content-Type: ${media.mimeType}\r\n\r\n`,
        ),
        media.buffer,
        encoder.encode('\r\n'),
      );
    }
    for (const [name, value] of Object.entries(upload.fields ?? {})) {
      const resolved = value.replace('{bytes}', () => String(total));
      chunks.push(
        encoder.encode(
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${resolved}\r\n`,
        ),
      );
    }
    chunks.push(...fileParts);
    chunks.push(encoder.encode(`--${boundary}--\r\n`));
    const body = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { body, boundary };
  }

  private async buildDirUploadBody(instanceKey: string,
    uploadDir: {
      token: string;
      fields: Record<string, string>;
      fileFieldPrefix: string;
      fileField?: string;
    },
    callId?: string,
  ): Promise<{ body: Uint8Array; boundary: string } | { error: string }> {
    const deposit = callId === undefined
      ? this.deps.takeDirDeposit(instanceKey, uploadDir.token)
      : this.deps.takeDirDeposit(instanceKey, uploadDir.token, callId);
    if (!deposit) {
      return { error: '目录过户票据无效(不存在 / 已使用 / 已过期)——请让主 agent 重新经 ghost_call 的 dir 参数过户目录' };
    }
    if (uploadDir.fileField !== undefined && deposit.files.length !== 1) {
      return { error: `uploadDir.fileField 要求票据恰含 1 个文件(实际 ${deposit.files.length} 个)——请让主 agent 用 ghost_call 的 dir 参数过户单个文件` };
    }
    const boundary = `----cindy-ghost-${randomUUID()}`;
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const declaredTotal = deposit.files.reduce((n, f) => n + f.size, 0);
    for (const [name, value] of Object.entries(uploadDir.fields)) {
      const resolved = value.replace('{bytes}', () => String(declaredTotal));
      chunks.push(
        encoder.encode(
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${resolved}\r\n`,
        ),
      );
    }
    let total = 0;
    for (let i = 0; i < deposit.files.length; i++) {
      const file = deposit.files[i];
      let bytes: Uint8Array;
      try {
        bytes = await file.read();
      } catch (err) {
        this.deps.log?.warn('ghost dir-upload read failed', { ghostId: instanceKey, relPath: file.relPath,
          error: err instanceof Error ? err.message : String(err),
        });
        return { error: `读取文件失败(${file.relPath}):文件可能已被移动、删除或占用——请让主 agent 重新过户目录后重试` };
      }
      if (bytes.byteLength > GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE) {
        return { error: `单文件超过限额(${file.relPath},上限 ${GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE} 字节)` };
      }
      total += bytes.byteLength;
      if (total > GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES) {
        return { error: `目录总体积超过限额(${GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES} 字节)` };
      }
      const rawName = uploadDir.fileField !== undefined
        ? (file.relPath.split('/').pop() ?? file.relPath)
        : file.relPath;
      const safeName = rawName.replace(/"/g, '%22').replace(/[\r\n]/g, '');
      const partField = uploadDir.fileField ?? `${uploadDir.fileFieldPrefix}${i}`;
      chunks.push(
        encoder.encode(
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${partField}"; filename="${safeName}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`,
        ),
        bytes,
        encoder.encode('\r\n'),
      );
    }
    chunks.push(encoder.encode(`--${boundary}--\r\n`));
    const body = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { body, boundary };
  }

  private async buildRawFileBody(
    instanceKey: string,
    rawFile: { kind: 'handoff' | 'library' | 'media'; ref: string; value: string; offset: number; length?: number },
    signal: AbortSignal,
    assertCurrent: () => void,
  ): Promise<{ body: Uint8Array; mimeType: string } | { error: string; limitBytes?: number; errorCode?: string }> {
    assertCurrent();
    signal.throwIfAborted();
    if (rawFile.kind === 'handoff') {
      const copy = await this.deps.readHandoffFileRange!(
        instanceKey,
        rawFile.ref,
        rawFile.offset,
        rawFile.length,
        GHOST_FETCH_RAW_FILE_MAX_BYTES,
        signal,
      );
      assertCurrent();
      signal.throwIfAborted();
      if (!copy) return { error: '交接文件已过期或已被删除,请让用户重新发送', errorCode: GHOST_HANDOFF_UNAVAILABLE };
      if (copy === 'changed') return { error: '交接文件在交出后被改动,已拒绝上传,请让用户重新发送', errorCode: GHOST_HANDOFF_UNAVAILABLE };
      if (copy === 'range_invalid') return { error: 'rawFile 读取范围超出文件大小', errorCode: 'RANGE_INVALID' };
      if (copy === 'too_large') {
        return {
          error: `rawFile 单次请求超过上限(${GHOST_FETCH_RAW_FILE_MAX_BYTES} 字节)`,
          errorCode: 'TOO_LARGE',
          limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES,
        };
      }
      return { body: copy.bytes, mimeType: copy.mimeType || 'application/octet-stream' };
    }
    if (rawFile.kind === 'media') {
      const media = await this.deps.readGhostMediaRange!(
        instanceKey,
        rawFile.value,
        rawFile.offset,
        rawFile.length,
        GHOST_FETCH_RAW_FILE_MAX_BYTES,
        signal,
      );
      assertCurrent();
      signal.throwIfAborted();
      if (!media || media === 'changed') return { error: '媒体文件不可用或无读取权限' };
      if (media === 'range_invalid') return { error: 'rawFile 读取范围超出文件大小', errorCode: 'RANGE_INVALID' };
      if (media === 'too_large') {
        return {
          error: `rawFile 单次请求超过上限(${GHOST_FETCH_RAW_FILE_MAX_BYTES} 字节)`,
          errorCode: 'TOO_LARGE',
          limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES,
        };
      }
      return {
        body: media.bytes,
        mimeType: media.mimeType || 'application/octet-stream',
      };
    }
    const rangeHeader = rawFile.length !== undefined
      ? `bytes=${rawFile.offset}-${rawFile.offset + rawFile.length - 1}`
      : (rawFile.offset > 0 ? `bytes=${rawFile.offset}-` : undefined);
    const response = await this.deps.readLibraryFile!(instanceKey, rawFile.value, signal, rangeHeader);
    assertCurrent();
    signal.throwIfAborted();
    if (response.status === 416) {
      await response.body?.cancel().catch(() => {});
      return { error: 'rawFile 读取范围超出文件大小', errorCode: 'RANGE_INVALID' };
    }
    if (!response.ok || (rangeHeader !== undefined && response.status !== 206)) {
      await response.body?.cancel().catch(() => {});
      return { error: 'Library 文件不可用' };
    }
    const declaredHeader = response.headers.get('content-length');
    const declared = declaredHeader !== null ? Number(declaredHeader) : Number.NaN;
    if (Number.isFinite(declared)) {
      if (declared > GHOST_FETCH_RAW_FILE_MAX_BYTES) {
        await response.body?.cancel().catch(() => {});
        return {
          error: `rawFile 单次请求超过上限(${GHOST_FETCH_RAW_FILE_MAX_BYTES} 字节)`,
          errorCode: 'TOO_LARGE',
          limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES,
        };
      }
      if (rawFile.length !== undefined && declared !== rawFile.length) {
        await response.body?.cancel().catch(() => {});
        return { error: 'rawFile 读取范围超出文件大小', errorCode: 'RANGE_INVALID' };
      }
    }
    const reader = response.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      while (reader) {
        const chunk = await reader.read();
        assertCurrent();
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > GHOST_FETCH_RAW_FILE_MAX_BYTES) {
          return {
            error: `rawFile 单次请求超过上限(${GHOST_FETCH_RAW_FILE_MAX_BYTES} 字节)`,
            errorCode: 'TOO_LARGE',
            limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES,
          };
        }
        parts.push(chunk.value);
      }
    } finally {
      await reader?.cancel().catch(() => {});
    }
    if (rawFile.length !== undefined && size !== rawFile.length) {
      return { error: 'rawFile 读取范围超出文件大小', errorCode: 'RANGE_INVALID' };
    }
    return {
      body: Buffer.concat(parts),
      mimeType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }
}
