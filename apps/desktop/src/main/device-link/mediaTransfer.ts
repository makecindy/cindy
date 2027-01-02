import { captureDestination, openTransferStage, type DestinationGuard } from './remoteAttachmentCore.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rename, rm, stat, open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import {
  DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS,
  DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS,
  DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS,
  DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC,
  DirectMediaRouteState,
  directUploadPrimaryCutoffMs,
  isSlowDirectUpload,
} from '@cindy/agent-net-protocol';
import { isSharedTaskMediaKey, type AttachmentIntegrity } from '@cindy/device-link';

import { sharedTaskMediaId } from './sharedTaskMediaContext.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { createLogger } from '../logger.js';
import { sourceFileReadError, withSourceFileHandleContext } from './sourceFileError';
import { mimeOf, MIME_BY_EXT } from './mediaMime';
import { createConnectionLine, DOWNLOAD_STALL_TIMEOUT_MS, DOWNLOAD_STALLED, trackStreamEnd } from './mediaStreamCore';
import { hasAgentNetMediaTarget, isAgentNetMediaReference, openThroughAgentNet, removeThroughAgentNet, uploadThroughAgentNet, captureAgentNetMediaGuard, assertLegacyMediaAllowed } from './agentNetMediaRouting.js';
export { DirectMediaRouteState } from '@cindy/agent-net-protocol';
export { mimeOf } from './mediaMime';

export const MAX_MEDIA_BYTES = 2 * 1024 * 1024 * 1024;
const routeDecisionEpochs = new WeakMap<DirectMediaRouteState, number>();

export interface UploadResult {
  key: string;
  size: number;
  contentType: string;
  sha256: string;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface DownloadResult {
  bytes: Buffer;
  contentType: string | null;
}

export class AttachmentIntegrityError extends Error {
  constructor(
    public readonly reason: 'size' | 'sha256',
    message: string,
  ) {
    super(message);
    this.name = 'AttachmentIntegrityError';
  }
}

export interface MediaTransferPorts {
  fetch: FetchLike;
  uploadFetch: FetchLike;
  deviceLinkApiFetch: ReturnType<typeof import('./deviceLinkApi.js').createDeviceLinkApi>['deviceLinkApiFetch'];
  officialDeviceLinkApiFetch: ReturnType<typeof import('./deviceLinkApi.js').createDeviceLinkApi>['officialDeviceLinkApiFetch'];
  requireAppCapability: typeof import('../appCapabilities.js').requireAppCapability;
  mediaRouteForUpload: (sharedTaskId: string | undefined) => DirectMediaRouteState;
  streamThreshold?: number;
  connectionsPerHost?: number;
}

export function createMediaTransfer(ports: MediaTransferPorts) {
const { deviceLinkApiFetch, officialDeviceLinkApiFetch, requireAppCapability } = ports;
const log = createLogger('device-link:mediaTransfer');

const STREAM_THRESHOLD = ports.streamThreshold ?? 64 * 1024 * 1024;

const PRESIGN_PUT_PATH = '/api/device-link/media/presign-put';
const PRESIGN_GET_PATH = '/api/device-link/media/presign-get';
const DELETE_PATH = '/api/device-link/media';

function extOf(localPath: string): string {
  const e = path.extname(localPath).replace(/^\.+/, '').toLowerCase();
  return e || 'bin';
}

interface PresignPutResponse {
  putUrl: string;
  key: string;
  expiresAt: string;
  accelerateUrl?: string;
}
interface PresignGetResponse {
  getUrl: string;
  expiresAt: string;
}

async function presignPut(
  size: number,
  ext: string,
  contentType: string,
  sharedTaskId = sharedTaskMediaId(),
): Promise<PresignPutResponse> {
  assertLegacyMediaAllowed();
  requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
  const apiFetch = sharedTaskId ? officialDeviceLinkApiFetch : deviceLinkApiFetch;
  return apiFetch<PresignPutResponse>(PRESIGN_PUT_PATH, {
    method: 'POST',
    body: { size, ext, contentType, ...(sharedTaskId ? { sharedTaskId } : {}) },
  });
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('UPLOAD_CANCELLED'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const REMOVE_REMOTE_TIMEOUT_MS = 15_000;
const DOWNLOAD_PRESIGN_TIMEOUT_MS = 8_000;
const DOWNLOAD_START_TIMEOUT_MS = 12_000;
const joinConnectionLine = createConnectionLine(ports.connectionsPerHost);

function mediaApiFetchFor(key: string): typeof deviceLinkApiFetch {
  return isSharedTaskMediaKey(key) ? officialDeviceLinkApiFetch : deviceLinkApiFetch;
}

async function presignGet(key: string, timeoutMs?: number): Promise<PresignGetResponse> {
  assertLegacyMediaAllowed();
  requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
  return mediaApiFetchFor(key)<PresignGetResponse>(PRESIGN_GET_PATH, {
    method: 'POST',
    body: { key },
    ...(timeoutMs ? { timeoutMs } : {}),
  });
}

type OssPutBody = ArrayBuffer | ReadableStream;

interface OssPutBodySource {
  create(): OssPutBody;
  localFailure?(): unknown;
  dispose?(): void;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '<invalid-url>';
  }
}

function failureHint(err: unknown): string {
  const seen = new Set<unknown>();
  const visit = (cur: unknown, depth: number): string | null => {
    if (!(cur instanceof Error) || depth > 4 || seen.has(cur)) return null;
    seen.add(cur);
    const code = (cur as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code) return code;
    const chromiumCode = /net::ERR_[A-Z0-9_]+/.exec(cur.message);
    if (chromiumCode) return chromiumCode[0];
    if (cur instanceof AggregateError) {
      for (const inner of cur.errors) {
        const hit = visit(inner, depth + 1);
        if (hit) return hit;
      }
    }
    return visit(cur.cause, depth + 1);
  };
  const hit = visit(err, 0);
  if (hit) return hit;
  if (err instanceof Error) return err.name === 'TypeError' ? 'NETWORK_ERROR' : err.name;
  return 'UNKNOWN';
}

class NonRetriableOssPutError extends Error {
  constructor(
    readonly inner: unknown,
    readonly httpStatus?: number,
  ) {
    super('non-retriable OSS PUT failure');
    this.name = 'NonRetriableOssPutError';
  }
}

class OssPutNetworkUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OssPutNetworkUnavailableError';
  }
}

const electronNetPreferredHosts = new Map<string, number>();
const TRANSPORT_PREFERENCE_TTL_MS = 30 * 60 * 1000;

interface OssPutTransport {
  name: 'undici' | 'electron-net';
  impl: FetchLike;
}

const UNDICI_TRANSPORT: OssPutTransport = {
  name: 'undici',
  impl: (url, init) => ports.uploadFetch(url, init),
};
const ELECTRON_NET_TRANSPORT: OssPutTransport = {
  name: 'electron-net',
  impl: (url, init) => ports.fetch(url, init),
};

function rememberElectronNetPreference(host: string, now: number): void {
  for (const [known, at] of electronNetPreferredHosts) {
    if (now - at >= TRANSPORT_PREFERENCE_TTL_MS) electronNetPreferredHosts.delete(known);
  }
  electronNetPreferredHosts.set(host, now);
}

function transportOrderFor(host: string): OssPutTransport[] {
  const preferredAt = electronNetPreferredHosts.get(host);
  if (preferredAt !== undefined && Date.now() - preferredAt < TRANSPORT_PREFERENCE_TTL_MS) {
    return [ELECTRON_NET_TRANSPORT, UNDICI_TRANSPORT];
  }
  if (preferredAt !== undefined) electronNetPreferredHosts.delete(host);
  return [UNDICI_TRANSPORT, ELECTRON_NET_TRANSPORT];
}

async function putBytesToOss(
  putUrl: string,
  bodySource: OssPutBodySource,
  contentType: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<void> {
  const host = hostOf(putUrl);
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'x-oss-object-acl': 'private',
  };
  const attempt = async (impl: FetchLike): Promise<void> => {
    let body: OssPutBody;
    try {
      body = bodySource.create();
    } catch (err) {
      throw new NonRetriableOssPutError(err);
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method: 'PUT',
      headers,
      body,
      ...(signal ? { signal } : {}),
    };
    if (body instanceof ReadableStream) init.duplex = 'half';
    const resp = await impl(putUrl, init as RequestInit);
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      const code = /<Code>([\w.-]{1,64})<\/Code>/.exec(txt)?.[1] ?? 'unknown';
      log.warn(`OSS PUT rejected status=${resp.status} host=${host} code=${code}`);
      throw new NonRetriableOssPutError(
        Object.assign(new Error(`OSS PUT 失败 (${resp.status})`), { httpStatus: resp.status }),
        resp.status,
      );
    }
    try {
      await resp.body?.cancel();
    } catch {
    }
  };

  const order = transportOrderFor(host);
  const cachedFallbackFirst = order[0]?.name === 'electron-net';
  const failures: string[] = [];
  const hints: string[] = [];
  for (const transport of order) {
    assertCurrent?.();
    try {
      signal?.throwIfAborted();
      await attempt(transport.impl);
    } catch (err) {
      if (signal?.aborted) {
        bodySource.dispose?.();
        throw new Error('UPLOAD_CANCELLED');
      }
      if (err instanceof NonRetriableOssPutError) {
        const retriableCacheArtifact =
          cachedFallbackFirst && transport.name === 'electron-net' && err.httpStatus !== undefined;
        if (!retriableCacheArtifact) {
          bodySource.dispose?.();
          throw err.inner;
        }
        electronNetPreferredHosts.delete(host);
        bodySource.dispose?.();
        failures.push(`${transport.name}:HTTP ${err.httpStatus}`);
        log.warn(
          `OSS PUT cached fallback rejected host=${host} status=${err.httpStatus}; retrying via undici`,
        );
        continue;
      }
      const localFailure = bodySource.localFailure?.();
      bodySource.dispose?.();
      if (localFailure !== undefined && localFailure !== null) throw localFailure;
      const detail = describeErrorChain(err);
      failures.push(`${transport.name}:${detail}`);
      hints.push(failureHint(err));
      log.warn(`OSS PUT transport failed host=${host} via=${transport.name}: ${detail}`);
      continue;
    }
    if (transport.name === 'electron-net') {
      if (failures.length > 0) {
        rememberElectronNetPreference(host, Date.now());
        log.info(
          `OSS PUT recovered via Electron net host=${host} (undici unusable: ${failures.join('; ')})`,
        );
      }
    } else {
      electronNetPreferredHosts.delete(host);
    }
    return;
  }
  const visibleHints = [...new Set(hints)].join(' / ');
  throw new OssPutNetworkUnavailableError(visibleHints ? `OSS 上传失败（${visibleHints}）` : 'OSS 上传失败');
}

const PUT_ATTEMPT_CUTOFF_CEILING_MS = 120_000;

function primaryUploadCutoffMs(sizeBytes: number | undefined, reportsProgress: boolean): number {
  if (reportsProgress) return directUploadPrimaryCutoffMs(sizeBytes ?? 1);
  if (sizeBytes === undefined) return DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS;
  const scaled = Math.ceil(Math.max(1, sizeBytes) / DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC) * 1000;
  return Math.max(
    directUploadPrimaryCutoffMs(sizeBytes),
    Math.min(PUT_ATTEMPT_CUTOFF_CEILING_MS, scaled),
  );
}

function isOssPutHttpError(err: unknown): boolean {
  return typeof (err as { httpStatus?: unknown } | null | undefined)?.httpStatus === 'number';
}

function isAccelerateFallbackError(err: unknown): boolean {
  return err instanceof OssPutNetworkUnavailableError || isOssPutHttpError(err);
}

interface OssPutRouteOptions {
  sizeBytes: number;
  sharedTaskId?: string;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  reportsProgress?: boolean;
  setProgressSink?: (sink: ((bytesSent: number) => void) | undefined) => void;
}

type ProbeAttemptResult =
  | { ok: true; elapsedMs: number }
  | { ok: false; timedOut: boolean; error: unknown };

async function putWithStallTimeout(
  url: string,
  bodySource: OssPutBodySource,
  contentType: string,
  opts: OssPutRouteOptions,
  mode: 'primary-probe' | 'preferred-accelerate' | 'full-budget',
): Promise<ProbeAttemptResult> {
  const probeController = new AbortController();
  const onParentAbort = () => probeController.abort(opts.signal?.reason);
  if (opts.signal?.aborted) onParentAbort();
  else opts.signal?.addEventListener('abort', onParentAbort, { once: true });

  const startedAt = Date.now();
  const cutoffMs = mode === 'full-budget'
    ? DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS
    : primaryUploadCutoffMs(opts.sizeBytes, Boolean(opts.reportsProgress));
  const checkSlowRate = mode === 'primary-probe';
  let timedOutByProbe = false;
  let settled = false;
  let lastBytesSent = 0;
  let cutoffTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let slowProbeTimer: ReturnType<typeof setTimeout> | undefined;

  const triggerProbeTimeout = () => {
    if (settled || probeController.signal.aborted) return;
    timedOutByProbe = true;
    probeController.abort();
  };

  if (opts.reportsProgress) {
    idleTimer = setTimeout(triggerProbeTimeout, cutoffMs);
    if (checkSlowRate) {
      slowProbeTimer = setTimeout(() => {
        if (settled || probeController.signal.aborted) return;
        const elapsedMs = Date.now() - startedAt;
        if (lastBytesSent < opts.sizeBytes && (lastBytesSent === 0 || isSlowDirectUpload(lastBytesSent, elapsedMs))) {
          triggerProbeTimeout();
        }
      }, DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS);
    }
    opts.setProgressSink?.((bytesSent) => {
      if (settled || probeController.signal.aborted || !Number.isFinite(bytesSent) || bytesSent <= 0) return;
      lastBytesSent = bytesSent;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(triggerProbeTimeout, cutoffMs);
      if (checkSlowRate) {
        const elapsedMs = Date.now() - startedAt;
        if (bytesSent < opts.sizeBytes && elapsedMs >= DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS && isSlowDirectUpload(bytesSent, elapsedMs)) {
          triggerProbeTimeout();
        }
      }
    });
  } else {
    cutoffTimer = setTimeout(triggerProbeTimeout, cutoffMs);
  }

  try {
    await putBytesToOss(url, bodySource, contentType, probeController.signal, opts.assertCurrent);
    return { ok: true, elapsedMs: Math.max(0, Date.now() - startedAt) };
  } catch (error) {
    if (opts.signal?.aborted) throw new Error('UPLOAD_CANCELLED');
    return { ok: false, timedOut: timedOutByProbe, error };
  } finally {
    settled = true;
    clearTimeout(cutoffTimer);
    clearTimeout(idleTimer);
    clearTimeout(slowProbeTimer);
    opts.setProgressSink?.(undefined);
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}

async function putPresignedToOss(
  presigned: Pick<PresignPutResponse, 'putUrl' | 'accelerateUrl'>,
  bodySource: OssPutBodySource,
  contentType: string,
  opts: OssPutRouteOptions,
): Promise<void> {
  let accelerateUrl: string | undefined;
  if (typeof presigned.accelerateUrl === 'string' && presigned.accelerateUrl !== presigned.putUrl) {
    try {
      const parsed = new URL(presigned.accelerateUrl);
      if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
        accelerateUrl = presigned.accelerateUrl;
      }
    } catch { }
  }
  if (!accelerateUrl) {
    await putBytesToOss(presigned.putUrl, bodySource, contentType, opts.signal, opts.assertCurrent);
    return;
  }

  const route = ports.mediaRouteForUpload(opts.sharedTaskId);
  const routeGeneration = route.generation;
  let routeEpoch = routeDecisionEpochs.get(route) ?? 0;
  const isRouteUnchanged = () =>
    route.generation === routeGeneration && (routeDecisionEpochs.get(route) ?? 0) === routeEpoch;
  const commitRouteDecision = (update: () => void, markTransition: boolean) => {
    if (!isRouteUnchanged()) return;
    const before = route.prefersAccelerate();
    update();
    if (markTransition || route.prefersAccelerate() !== before) {
      routeEpoch += 1;
      routeDecisionEpochs.set(route, routeEpoch);
    }
  };

  const recoverFromAccelerateProbe = async (
    accAttempt: { ok: false; timedOut: boolean; error: unknown },
    wasPreferred: boolean,
  ): Promise<void> => {
    const accErr = accAttempt.timedOut
      ? new OssPutNetworkUnavailableError('OSS 上传失败（ETIMEDOUT）')
      : accAttempt.error;
    if (opts.signal?.aborted || (!accAttempt.timedOut && !isAccelerateFallbackError(accErr))) {
      throw accErr;
    }
    opts.assertCurrent?.();
    log.warn(
      accAttempt.timedOut
        ? `OSS PUT accelerate route stalled host=${hostOf(accelerateUrl)}; falling back to default host=${hostOf(presigned.putUrl)}`
        : `OSS PUT accelerate route failed host=${hostOf(accelerateUrl)}; falling back to default host=${hostOf(presigned.putUrl)}`,
    );
    const primaryFallback = await putWithStallTimeout(
      presigned.putUrl,
      bodySource,
      contentType,
      opts,
      'full-budget',
    );
    if (primaryFallback.ok) {
      if (wasPreferred || accAttempt.timedOut || accErr instanceof OssPutNetworkUnavailableError) {
        commitRouteDecision(() => route.clearAccelerate(), true);
      }
      commitRouteDecision(() => route.notePrimaryHealthy(), false);
      log.info(`OSS PUT recovered via default host=${hostOf(presigned.putUrl)}`);
      return;
    }
    const primaryErr = primaryFallback.timedOut
      ? new OssPutNetworkUnavailableError('OSS 上传失败（ETIMEDOUT）')
      : primaryFallback.error;
    if (
      opts.signal?.aborted ||
      !accAttempt.timedOut ||
      opts.reportsProgress ||
      primaryFallback.timedOut ||
      !(primaryErr instanceof OssPutNetworkUnavailableError)
    ) {
      if (wasPreferred && !opts.signal?.aborted && !isOssPutHttpError(accAttempt.error) && !(primaryErr instanceof OssPutNetworkUnavailableError)) {
        commitRouteDecision(() => route.clearAccelerate(), true);
      }
      throw primaryErr;
    }
    opts.assertCurrent?.();
    log.warn(`OSS PUT default route unavailable after accelerate timeout host=${hostOf(presigned.putUrl)}; retrying accelerate with full budget host=${hostOf(accelerateUrl)}`);
    const retry = await putWithStallTimeout(
      accelerateUrl,
      bodySource,
      contentType,
      opts,
      'full-budget',
    );
    if (!retry.ok) {
      throw retry.timedOut
        ? new OssPutNetworkUnavailableError('OSS 上传失败（ETIMEDOUT）')
        : retry.error;
    }
    if (wasPreferred) {
      commitRouteDecision(() => route.noteAccelerateHealthy(), false);
    } else {
      commitRouteDecision(() => route.preferAccelerate(), true);
    }
    log.info(`OSS PUT completed via accelerate host=${hostOf(accelerateUrl)}`);
  };

  if (route.prefersAccelerate()) {
    const preferred = await putWithStallTimeout(
      accelerateUrl,
      bodySource,
      contentType,
      opts,
      'preferred-accelerate',
    );
    if (preferred.ok) {
      commitRouteDecision(() => route.noteAccelerateHealthy(), false);
      return;
    }
    await recoverFromAccelerateProbe(preferred, true);
    return;
  }

  const primaryMode = route.prefersAccelerate(true)
    ? 'primary-probe'
    : 'full-budget';
  const primary = await putWithStallTimeout(
    presigned.putUrl,
    bodySource,
    contentType,
    opts,
    primaryMode,
  );
  if (primary.ok) {
    commitRouteDecision(
      () => route.notePrimaryUploadOutcome(opts.sizeBytes, primary.elapsedMs, true),
      false,
    );
    return;
  }
  if (!primary.timedOut && !(primary.error instanceof OssPutNetworkUnavailableError)) {
    throw primary.error;
  }
  const primaryFailureKind: 'probe-timeout' | 'network-unavailable' =
    primaryMode === 'primary-probe' && primary.timedOut
      ? 'probe-timeout'
      : 'network-unavailable';

  opts.assertCurrent?.();
  log.warn(
    primaryFailureKind === 'probe-timeout'
      ? `OSS PUT default route slow host=${hostOf(presigned.putUrl)}; retrying via accelerate host=${hostOf(accelerateUrl)}`
      : `OSS PUT default route unavailable host=${hostOf(presigned.putUrl)}; retrying via accelerate host=${hostOf(accelerateUrl)}`,
  );
  const accAttempt = await putWithStallTimeout(
    accelerateUrl,
    bodySource,
    contentType,
    opts,
    primaryFailureKind === 'probe-timeout' ? 'preferred-accelerate' : 'full-budget',
  );
  if (accAttempt.ok) {
    commitRouteDecision(() => route.preferAccelerate(), true);
    log.info(`OSS PUT recovered via accelerate host=${hostOf(accelerateUrl)}`);
    return;
  }
  if (primaryFailureKind !== 'probe-timeout') {
    throw accAttempt.timedOut
      ? new OssPutNetworkUnavailableError('OSS 上传失败（ETIMEDOUT）')
      : accAttempt.error;
  }
  await recoverFromAccelerateProbe(accAttempt, false);
}

async function uploadLocalFile(
  localPath: string,
  opts: {
    contentType?: string;
    extHint?: string;
    maxBytes?: number;
    onProgress?: (uploadedBytes: number) => void;
    onSourceRead?: (bytes: number) => void;
    signal?: AbortSignal;
    assertCurrent?: () => void;
  } = {},
): Promise<UploadResult> {
  opts = { ...opts, assertCurrent: captureAgentNetMediaGuard(opts.assertCurrent) };
  opts.assertCurrent?.();
  const st = await withSourceFileHandleContext(localPath, () => stat(localPath));
  opts.assertCurrent?.();
  if (!st.isFile()) throw new Error(`不是文件: ${localPath}`);
  const size = st.size;
  if (opts.maxBytes !== undefined) {
    if (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 0) {
      throw new Error('INVALID_FILE_SIZE_LIMIT');
    }
    if (size > opts.maxBytes) throw new Error('REMOTE_FILE_TOO_LARGE');
  }
  if (size > MAX_MEDIA_BYTES) {
    throw new Error(`文件超过上限 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024 / 1024)}GB`);
  }
  const ext =
    opts.extHint !== undefined ? opts.extHint.replace(/^\.+/, '').toLowerCase() : extOf(localPath);
  const contentType = opts.contentType ?? mimeOf(ext);
  opts.signal?.throwIfAborted();
  if (hasAgentNetMediaTarget()) {
    const handle = await withSourceFileHandleContext(localPath, () => open(localPath, 'r'));
    try {
      const initial = await handle.stat();
      if (!initial.isFile() || initial.size !== size || initial.mtimeMs !== st.mtimeMs) throw new Error('MEDIA_SOURCE_CHANGED');
      const uploaded = await uploadThroughAgentNet(size, contentType, async (offset, length) => {
        opts.assertCurrent?.(); opts.signal?.throwIfAborted();
        const bytes = Buffer.alloc(length);
        let readBytes = 0;
        while (readBytes < length) {
          const result = await withSourceFileHandleContext(localPath, () => handle.read(bytes, readBytes, length - readBytes, offset + readBytes));
          if (!result.bytesRead) throw new Error('MEDIA_SOURCE_CHANGED');
          readBytes += result.bytesRead;
        }
        if (offset + length === size) {
          const final = await handle.stat(); if (final.size !== size || final.mtimeMs !== initial.mtimeMs) throw new Error('MEDIA_SOURCE_CHANGED');
        }
        if (opts.onSourceRead) {
          opts.assertCurrent?.(); opts.signal?.throwIfAborted();
          opts.onSourceRead(offset + length);
        }
        return bytes;
      }, opts);
      if (!uploaded) throw new Error('AGENT_NET_MEDIA_TARGET_CHANGED');
      return uploaded;
    } finally { await handle.close(); }
  }
  const sharedTaskId = sharedTaskMediaId();
  const sourcesClosed: Promise<void>[] = [];

  if (size <= STREAM_THRESHOLD) {
    const readController = new AbortController();
    const onParentAbort = () => readController.abort(opts.signal?.reason);
    if (opts.signal?.aborted) onParentAbort();
    else opts.signal?.addEventListener('abort', onParentAbort, { once: true });

    let parallelFailed = false;
    let presignedKey: string | null = null;
    let removeScheduled: Promise<void> | null = null;
    const discardPresigned = (objectKey: string): Promise<void> => {
      if (!removeScheduled) removeScheduled = removeRemote(objectKey);
      return removeScheduled;
    };

    const presignPromise = abortable(presignPut(size, ext, contentType, sharedTaskId), opts.signal).then(
      (result) => {
        presignedKey = result.key;
        if (parallelFailed) void discardPresigned(result.key);
        return result;
      },
      (error) => {
        readController.abort();
        throw error;
      },
    );
    const readAndHashPromise = (async (): Promise<{ buf: Buffer; sha256: string }> => {
      let buf: Buffer;
      if (opts.maxBytes !== undefined) {
        const chunks: Buffer[] = [];
        let received = 0;
        const source = createReadStream(
          localPath,
          opts.signal ? { end: size, signal: readController.signal } : { end: size },
        );
        const onReadAbort = () => {
          source.destroy(new DOMException('aborted', 'AbortError'));
        };
        if (readController.signal.aborted) onReadAbort();
        else readController.signal.addEventListener('abort', onReadAbort, { once: true });
        sourcesClosed.push(new Promise((resolve) => source.once('close', () => resolve())));
        try {
          await withSourceFileHandleContext(localPath, async () => {
            for await (const chunk of source) {
              received += chunk.length;
              if (received > size) throw new Error('REMOTE_FILE_TOO_LARGE');
              chunks.push(chunk);
            }
          });
        } finally {
          readController.signal.removeEventListener('abort', onReadAbort);
        }
        buf = Buffer.concat(chunks);
      } else {
        buf = await withSourceFileHandleContext(localPath, () =>
          readFile(localPath, { signal: readController.signal }));
      }
      opts.assertCurrent?.();
      if (buf.byteLength !== size) {
        throw new Error(`文件在上传前发生变化:预期 ${size} 字节,实际 ${buf.byteLength} 字节`);
      }
      const digest = createHash('sha256').update(buf).digest('hex');
      return { buf, sha256: digest };
    })();
    void presignPromise.catch(() => undefined);
    void readAndHashPromise.catch(() => undefined);

    let presigned: PresignPutResponse;
    let prepared: { buf: Buffer; sha256: string };
    try {
      [presigned, prepared] = await Promise.all([presignPromise, readAndHashPromise]);
    } catch (error) {
      parallelFailed = true;
      readController.abort();
      await Promise.all([readAndHashPromise.catch(() => undefined), ...sourcesClosed]);
      if (presignedKey) {
        const removing = discardPresigned(presignedKey);
        if (!opts.signal?.aborted) await removing;
      } else if (!opts.signal?.aborted) {
        await abortable(presignPromise, opts.signal).then(
          (res) => discardPresigned(res.key),
          () => undefined,
        ).catch(() => undefined);
      }
      if (opts.signal?.aborted) throw new Error('UPLOAD_CANCELLED');
      throw error;
    } finally {
      opts.signal?.removeEventListener('abort', onParentAbort);
    }

    const { key } = presigned;
    try {
      opts.assertCurrent?.();
      opts.signal?.throwIfAborted();
      await putPresignedToOss(
        presigned,
        { create: () => exactArrayBuffer(prepared.buf) },
        contentType,
        {
          sizeBytes: size,
          sharedTaskId,
          signal: opts.signal,
          assertCurrent: opts.assertCurrent,
        },
      );
      opts.onProgress?.(size);
      opts.assertCurrent?.();
      opts.signal?.throwIfAborted();
    } catch (error) {
      const removing = discardPresigned(key);
      await (opts.signal?.aborted ? Promise.all(sourcesClosed) : removing);
      throw error;
    }
    log.debug(`uploaded size=${size} ct=${contentType} integrity=sha256`);
    return { key, size, contentType, sha256: prepared.sha256 };
  }

  const presigned = await abortable(presignPut(size, ext, contentType, sharedTaskId), opts.signal);
  const { key } = presigned;
  let sha256: string;
  interface StreamAttempt {
    sent: number;
    sha256: string;
    sourceError: unknown;
    dispose(): void;
  }
  const attempts: StreamAttempt[] = [];

  try {
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
    let progressSink: ((bytesSent: number) => void) | undefined;
    const bodySource: OssPutBodySource = {
      create(): ReadableStream {
        const source = createReadStream(
          localPath,
          opts.maxBytes !== undefined ? { end: size } : undefined,
        );
        sourcesClosed.push(new Promise((resolve) => source.once('close', () => resolve())));
        const hasher = createHash('sha256');
        const current: StreamAttempt = {
          sent: 0,
          sha256: '',
          sourceError: null,
          dispose() {
            source.destroy();
            counter.destroy();
          },
        };
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            try { opts.assertCurrent?.(); } catch (error) { current.sourceError = error; cb(error as Error); return; }
            current.sent += chunk.length;
            if (opts.maxBytes !== undefined && current.sent > size) {
              const error = new Error('REMOTE_FILE_TOO_LARGE');
              current.sourceError = error;
              cb(error);
              return;
            }
            hasher.update(chunk);
            if (attempts.at(-1) === current) {
              progressSink?.(current.sent);
              opts.onProgress?.(current.sent);
            }
            cb(null, chunk);
          },
          flush(cb) {
            current.sha256 = hasher.digest('hex');
            cb();
          },
        });
        source.on('error', (err) => {
          const failure = sourceFileReadError(err, localPath);
          current.sourceError = failure;
          counter.destroy(failure);
        });
        attempts.push(current);
        return Readable.toWeb(source.pipe(counter)) as unknown as ReadableStream;
      },
      localFailure: () => attempts.at(-1)?.sourceError ?? null,
      dispose: () => attempts.at(-1)?.dispose(),
    };
    await putPresignedToOss(presigned, bodySource, contentType, {
      sizeBytes: size,
      sharedTaskId,
      signal: opts.signal,
      assertCurrent: opts.assertCurrent,
      reportsProgress: true,
      setProgressSink: (sink) => { progressSink = sink; },
    });
    const uploadedAttempt = attempts.at(-1);
    if (!uploadedAttempt || uploadedAttempt.sent !== size) {
      throw new Error(
        `文件在上传期间发生变化：预期 ${size} 字节，实际 ${uploadedAttempt?.sent ?? 0} 字节`,
      );
    }
    if (!uploadedAttempt.sha256) throw new Error('上传流未读完，无法确认字节摘要');
    sha256 = uploadedAttempt.sha256;
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    for (const attempt of attempts) attempt.dispose();
    const removing = removeRemote(key);
    await Promise.all(sourcesClosed);
    if (!opts.signal?.aborted) await removing;
    throw error;
  }
  log.debug(`uploaded size=${size} ct=${contentType} integrity=sha256`);
  return { key, size, contentType, sha256 };
}

async function uploadBuffer(
  bytes: Buffer,
  opts: { ext: string; contentType?: string; signal?: AbortSignal; assertCurrent?: () => void },
): Promise<UploadResult> {
  opts = { ...opts, assertCurrent: captureAgentNetMediaGuard(opts.assertCurrent) };
  opts.assertCurrent?.();
  opts.signal?.throwIfAborted();
  const size = bytes.byteLength;
  if (size <= 0) throw new Error('uploadBuffer: 空字节');
  if (size > MAX_MEDIA_BYTES) {
    throw new Error(`文件超过上限 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024 / 1024)}GB`);
  }
  const ext = extOf(`x.${opts.ext}`);
  const contentType = opts.contentType ?? mimeOf(ext);
  if (hasAgentNetMediaTarget()) {
    const uploaded = await uploadThroughAgentNet(size, contentType, async (offset, length) => bytes.subarray(offset, offset + length), opts);
    if (!uploaded) throw new Error('AGENT_NET_MEDIA_TARGET_CHANGED'); return uploaded;
  }
  const sharedTaskId = sharedTaskMediaId();
  const presigned = await abortable(presignPut(size, ext, contentType, sharedTaskId), opts.signal);
  const { key } = presigned;
  const ab = exactArrayBuffer(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    opts.assertCurrent?.();
    await putPresignedToOss(presigned, { create: () => ab }, contentType, {
      sizeBytes: size,
      sharedTaskId,
      signal: opts.signal,
      assertCurrent: opts.assertCurrent,
    });
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    const removing = removeRemote(key);
    if (!opts.signal?.aborted) await removing;
    throw error;
  }
  log.debug(`uploaded(buffer) size=${size} ct=${contentType} integrity=sha256`);
  return { key, size, contentType, sha256 };
}

function exactArrayBuffer(buf: Buffer): ArrayBuffer {
  if (
    buf.buffer instanceof ArrayBuffer &&
    buf.byteOffset === 0 &&
    buf.byteLength === buf.buffer.byteLength
  ) {
    return buf.buffer;
  }
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

function watchDownload(signal?: AbortSignal) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });
  let stalled = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let startWatchdog: ReturnType<typeof setTimeout> | undefined;
  let waitingForConnection = false;
  let leaveConnectionLine = () => {};
  const abortStalled = () => {
    stalled = true;
    controller.abort();
  };
  const expectProgressWithin = (ms: number) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(abortStalled, ms);
  };
  const noteByteProgress = (bytes: number) => {
    if (!Number.isFinite(bytes) || bytes <= 0 || controller.signal.aborted) return;
    clearTimeout(startWatchdog);
    startWatchdog = undefined;
    expectProgressWithin(DOWNLOAD_STALL_TIMEOUT_MS);
  };
  const untilAborted = <T>(promise: Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(controller.signal.reason);
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
      promise
        .then(resolve, reject)
        .finally(() => controller.signal.removeEventListener('abort', onAbort));
    });
  const stopTimers = () => {
    waitingForConnection = false;
    clearTimeout(watchdog);
    clearTimeout(startWatchdog);
  };
  const enterConnectionLine = (url: string, untimedWhileWaiting: boolean) => {
    const place = joinConnectionLine(hostOf(url), () => {
      if (!waitingForConnection) return;
      waitingForConnection = false;
      startWatchdog = setTimeout(abortStalled, DOWNLOAD_START_TIMEOUT_MS);
    });
    leaveConnectionLine = place.leave;
    controller.signal.addEventListener('abort', place.leave, { once: true });
    if (!place.waiting || !untimedWhileWaiting) return;
    stopTimers();
    waitingForConnection = true;
  };
  return {
    controller,
    noteByteProgress,
    stopTimers,
    async open(key: string, stream?: { range?: string }): Promise<Response> {
      startWatchdog = setTimeout(abortStalled, DOWNLOAD_START_TIMEOUT_MS);
      expectProgressWithin(DOWNLOAD_PRESIGN_TIMEOUT_MS);
      const signed = isAgentNetMediaReference(key) ? null : await untilAborted(presignGet(key, DOWNLOAD_PRESIGN_TIMEOUT_MS + 1_000));
      expectProgressWithin(DOWNLOAD_STALL_TIMEOUT_MS);
      if (signed) enterConnectionLine(signed.getUrl, stream !== undefined);
      const headers: Record<string, string> = stream?.range ? { Range: stream.range } : {};
      const resp = await untilAborted(signed ? ports.fetch(signed.getUrl, { method: 'GET', headers, signal: controller.signal })
        : openThroughAgentNet(key, undefined, controller.signal, noteByteProgress));
      if (!resp.ok) throw Object.assign(new Error(`OSS GET 失败 (${resp.status})`), { code: 'OSS_DOWNLOAD_FAILED', status: resp.status });
      expectProgressWithin(DOWNLOAD_STALL_TIMEOUT_MS);
      return resp;
    },
    failure: (error: unknown) => stalled
      ? Object.assign(new Error('附件下载超时:网络长时间没有响应。'), { code: DOWNLOAD_STALLED })
      : error,
    dispose() {
      stopTimers();
      leaveConnectionLine();
      signal?.removeEventListener('abort', forwardAbort);
    },
  };
}

async function downloadToBuffer(key: string): Promise<DownloadResult> {
  const watch = watchDownload();
  try {
    const resp = await watch.open(key);
    const chunks: Buffer[] = [];
    if (resp.body) {
      await pipeline(
        Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]),
        async (source: AsyncIterable<Buffer>) => {
          for await (const chunk of source) {
            watch.noteByteProgress(chunk.length);
            chunks.push(chunk);
          }
        },
        { signal: watch.controller.signal },
      );
    }
    return { bytes: Buffer.concat(chunks), contentType: resp.headers.get('content-type') };
  } catch (error) {
    watch.controller.abort();
    throw watch.failure(error);
  } finally {
    watch.dispose();
  }
}

async function openMediaStream(
  key: string,
  rangeHeader?: string,
  signal?: AbortSignal,
): Promise<Response> {
  if (isAgentNetMediaReference(key)) return openThroughAgentNet(key, rangeHeader, signal);
  const watch = watchDownload(signal);
  try {
    const resp = await watch.open(key, { range: rangeHeader });
    watch.stopTimers();
    if (!resp.body) {
      watch.dispose();
      return resp;
    }
    return new Response(trackStreamEnd(resp.body, watch.dispose), { status: resp.status, headers: resp.headers });
  } catch (error) {
    watch.controller.abort();
    watch.dispose();
    throw watch.failure(error);
  }
}

async function downloadToFile(
  key: string,
  destPath: string,
  expected?: AttachmentIntegrity,
  onProgress?: (downloadedBytes: number) => void,
  signal?: AbortSignal,
  guard?: DestinationGuard,
): Promise<void> {
  const scope = guard && captureDestination(destPath, guard);
  const watch = watchDownload(signal);
  const { controller } = watch;
  try {
    const resp = await watch.open(key);
    if (!resp.body) throw Object.assign(new Error('OSS GET 响应无 body'), { code: 'OSS_DOWNLOAD_EMPTY', status: resp.status });
    const partPath = `${destPath}.${randomUUID()}.part`;
    const hasher = createHash('sha256');
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        watch.noteByteProgress(chunk.length);
        size += chunk.length;
        if (expected && size > expected.size) {
          cb(new AttachmentIntegrityError('size', '附件下载超出声明大小。'));
          return;
        }
        hasher.update(chunk);
        try {
          onProgress?.(size);
          scope?.write();
        } catch (error) {
          cb(error as Error);
          return;
        }
        cb(null, chunk);
      },
    });
    let stage: Awaited<ReturnType<typeof openTransferStage>> | undefined;
    try {
      if (scope) {
        scope.write();
        stage = await openTransferStage(partPath, scope.directory);
        scope.write();
      }
      await pipeline(
        Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]),
        counter,
        stage ? stage.handle.createWriteStream() : createWriteStream(partPath, { flags: 'wx' }),
        { signal: controller.signal },
      );
      watch.stopTimers();
      const sha256 = hasher.digest('hex');
      if (expected && size !== expected.size) {
        throw new AttachmentIntegrityError(
          'size',
          `附件下载不完整:预期 ${expected.size} 字节,实际 ${size} 字节,请重新上传。`,
        );
      }
      if (expected && sha256 !== expected.sha256) {
        throw new AttachmentIntegrityError(
          'sha256',
          '附件完整性校验失败:下载内容与发送端不一致,请重新上传。',
        );
      }
      if (scope) {
        controller.signal.throwIfAborted();
        scope.write();
      }
      if (stage) await stage.publish(destPath);
      else await rename(partPath, destPath);
      if (scope) {
        signal?.throwIfAborted();
        scope.deliver();
        stage?.verify(destPath);
      }
    } catch (error) {
      watch.stopTimers();
      if (!controller.signal.aborted) controller.abort();
      await resp.body.cancel().catch(() => undefined);
      if (scope) await stage?.discard();
      else await rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    throw watch.failure(error);
  } finally {
    watch.dispose();
  }
}

async function removeRemote(key: string, assertCurrent?: () => void): Promise<void> {
  try {
    requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
    assertCurrent?.();
    if (isAgentNetMediaReference(key)) { await removeThroughAgentNet(key); return; }
    await mediaApiFetchFor(key)<{ deleted: boolean }>(DELETE_PATH, {
      method: 'DELETE',
      body: { key },
      timeoutMs: REMOVE_REMOTE_TIMEOUT_MS,
      ...(assertCurrent && { beforeHop: assertCurrent, beforeDispatch: assertCurrent }),
    });
    log.debug('removed');
  } catch (err) {
    log.warn(`removeRemote failed: ${String(err)}`);
  }
}

const __testing = {
  extOf,
  mimeOf,
  MIME_BY_EXT,
  STREAM_THRESHOLD,
  MAX_MEDIA_BYTES,
  electronNetPreferredHosts,
  TRANSPORT_PREFERENCE_TTL_MS,
  exactArrayBuffer,
  primaryUploadCutoffMs,
};

return { uploadLocalFile, uploadBuffer, downloadToBuffer, openMediaStream, downloadToFile, removeRemote, __testing };
}
