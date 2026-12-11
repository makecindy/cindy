import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, rename, rm, stat, open } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { isSharedTaskMediaKey, type AttachmentIntegrity } from '@cindy/device-link';

import { sharedTaskMediaId } from './sharedTaskMediaContext.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { createLogger } from '../logger.js';
import { sourceFileReadError, withSourceFileHandleContext } from './sourceFileError';
import { mimeOf, MIME_BY_EXT } from './mediaMime';
import { hasAgentNetMediaTarget, isAgentNetMediaReference, openThroughAgentNet, removeThroughAgentNet, uploadThroughAgentNet, captureAgentNetMediaGuard, assertLegacyMediaAllowed } from './agentNetMediaRouting.js';
export { mimeOf } from './mediaMime';

export const MAX_MEDIA_BYTES = 2 * 1024 * 1024 * 1024;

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
}

export function createMediaTransfer(ports: MediaTransferPorts) {
const { deviceLinkApiFetch, officialDeviceLinkApiFetch, requireAppCapability } = ports;
const log = createLogger('device-link:mediaTransfer');

const STREAM_THRESHOLD = 64 * 1024 * 1024;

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
): Promise<PresignPutResponse> {
  assertLegacyMediaAllowed();
  requireAppCapability('canUseDeviceLink', 'Device Link requires a Cindy account.');
  const sharedTaskId = sharedTaskMediaId();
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
const DOWNLOAD_STALL_TIMEOUT_MS = 15_000;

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
      log.warn(`OSS PUT rejected status=${resp.status} host=${host} body=${txt.slice(0, 200)}`);
      throw new NonRetriableOssPutError(new Error(`OSS PUT 失败 (${resp.status})`), resp.status);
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

async function putPresignedToOss(
  presigned: Pick<PresignPutResponse, 'putUrl' | 'accelerateUrl'>,
  bodySource: OssPutBodySource,
  contentType: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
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
  try {
    await putBytesToOss(presigned.putUrl, bodySource, contentType, signal, assertCurrent);
  } catch (err) {
    if (!accelerateUrl || !(err instanceof OssPutNetworkUnavailableError)) throw err;
    log.warn(`OSS PUT default route unavailable host=${hostOf(presigned.putUrl)}; retrying via accelerate host=${hostOf(accelerateUrl)}`);
    await putBytesToOss(accelerateUrl, bodySource, contentType, signal, assertCurrent);
    log.info(`OSS PUT recovered via accelerate host=${hostOf(accelerateUrl)}`);
  }
}

async function uploadLocalFile(
  localPath: string,
  opts: {
    contentType?: string;
    extHint?: string;
    maxBytes?: number;
    onProgress?: (uploadedBytes: number) => void;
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
        return bytes;
      }, opts);
      if (!uploaded) throw new Error('AGENT_NET_MEDIA_TARGET_CHANGED');
      return uploaded;
    } finally { await handle.close(); }
  }
  const presigned = await abortable(presignPut(size, ext, contentType), opts.signal);
  const { key } = presigned;
  let sha256: string;
  const sourcesClosed: Promise<void>[] = [];

  try {
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
    if (size <= STREAM_THRESHOLD) {
      let buf: Buffer;
      if (opts.maxBytes !== undefined) {
        const chunks: Buffer[] = [];
        let received = 0;
        const source = createReadStream(localPath, {
          end: size,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        sourcesClosed.push(new Promise((resolve) => source.once('close', () => resolve())));
        await withSourceFileHandleContext(localPath, async () => {
          for await (const chunk of source) {
            received += chunk.length;
            if (received > size) throw new Error('REMOTE_FILE_TOO_LARGE');
            chunks.push(chunk);
          }
        });
        buf = Buffer.concat(chunks);
      } else {
        buf = await withSourceFileHandleContext(localPath, () =>
          readFile(localPath, opts.signal ? { signal: opts.signal } : undefined));
      }
      opts.assertCurrent?.();
      if (buf.byteLength !== size) {
        throw new Error(`文件在上传前发生变化:预期 ${size} 字节,实际 ${buf.byteLength} 字节`);
      }
      sha256 = createHash('sha256').update(buf).digest('hex');
      await putPresignedToOss(
        presigned,
        { create: () => exactArrayBuffer(buf) },
        contentType,
        opts.signal,
        opts.assertCurrent,
      );
      opts.onProgress?.(size);
    } else {
      interface StreamAttempt {
        sent: number;
        sha256: string;
        sourceError: unknown;
        dispose(): void;
      }
      const attempts: StreamAttempt[] = [];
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
              if (attempts.at(-1) === current) opts.onProgress?.(current.sent);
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
      await putPresignedToOss(presigned, bodySource, contentType, opts.signal, opts.assertCurrent);
      const uploadedAttempt = attempts.at(-1);
      if (!uploadedAttempt || uploadedAttempt.sent !== size) {
        throw new Error(
          `文件在上传期间发生变化：预期 ${size} 字节，实际 ${uploadedAttempt?.sent ?? 0} 字节`,
        );
      }
      if (!uploadedAttempt.sha256) throw new Error('上传流未读完，无法确认字节摘要');
      sha256 = uploadedAttempt.sha256;
    }
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    const removing = removeRemote(key);
    await (opts.signal?.aborted ? Promise.all(sourcesClosed) : removing);
    throw error;
  }
  log.debug(`uploaded key=${key} size=${size} ct=${contentType} integrity=sha256`);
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
  const presigned = await abortable(presignPut(size, ext, contentType), opts.signal);
  const { key } = presigned;
  const ab = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    opts.assertCurrent?.();
    await putPresignedToOss(presigned, { create: () => ab }, contentType, opts.signal, opts.assertCurrent);
    opts.assertCurrent?.();
    opts.signal?.throwIfAborted();
  } catch (error) {
    const removing = removeRemote(key);
    if (!opts.signal?.aborted) await removing;
    throw error;
  }
  log.debug(`uploaded(buffer) key=${key} size=${size} ct=${contentType} integrity=sha256`);
  return { key, size, contentType, sha256 };
}

function exactArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

async function downloadToBuffer(key: string): Promise<DownloadResult> {
  if (isAgentNetMediaReference(key)) { const response = await openThroughAgentNet(key); return { bytes: Buffer.from(await response.arrayBuffer()), contentType: response.headers.get('content-type') }; }
  const { getUrl } = await presignGet(key);
  const resp = await ports.fetch(getUrl, { method: 'GET' });
  if (!resp.ok) {
    throw new Error(`OSS GET 失败 (${resp.status})`);
  }
  const ab = await resp.arrayBuffer();
  return { bytes: Buffer.from(ab), contentType: resp.headers.get('content-type') };
}

async function openMediaStream(
  key: string,
  rangeHeader?: string,
  signal?: AbortSignal,
): Promise<Response> {
  if (isAgentNetMediaReference(key)) return openThroughAgentNet(key, rangeHeader, signal);
  const { getUrl } = await presignGet(key);
  const headers: Record<string, string> = {};
  if (rangeHeader) headers['Range'] = rangeHeader;
  const resp = await ports.fetch(getUrl, { method: 'GET', headers, signal });
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`OSS GET(range) 失败 (${resp.status})`);
  }
  return resp;
}

async function downloadToFile(
  key: string,
  destPath: string,
  expected?: AttachmentIntegrity,
  onProgress?: (downloadedBytes: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) forwardAbort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });
  let stalled = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let startWatchdog: ReturnType<typeof setTimeout> | undefined;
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
  try {
    startWatchdog = setTimeout(abortStalled, DOWNLOAD_START_TIMEOUT_MS);
    expectProgressWithin(DOWNLOAD_PRESIGN_TIMEOUT_MS);
    const signed = isAgentNetMediaReference(key) ? null : await untilAborted(presignGet(key, DOWNLOAD_PRESIGN_TIMEOUT_MS + 1_000));
    expectProgressWithin(DOWNLOAD_STALL_TIMEOUT_MS);
    const resp = await untilAborted(signed ? ports.fetch(signed.getUrl, { method: 'GET', signal: controller.signal })
      : openThroughAgentNet(key, undefined, controller.signal, noteByteProgress));
    if (!resp.ok) throw Object.assign(new Error(`OSS GET 失败 (${resp.status})`), { code: 'OSS_DOWNLOAD_FAILED', status: resp.status });
    if (!resp.body) throw Object.assign(new Error('OSS GET 响应无 body'), { code: 'OSS_DOWNLOAD_EMPTY', status: resp.status });
    expectProgressWithin(DOWNLOAD_STALL_TIMEOUT_MS);
    const partPath = `${destPath}.${randomUUID()}.part`;
    const hasher = createHash('sha256');
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        noteByteProgress(chunk.length);
        size += chunk.length;
        if (expected && size > expected.size) {
          cb(new AttachmentIntegrityError('size', '附件下载超出声明大小。'));
          return;
        }
        hasher.update(chunk);
        onProgress?.(size);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]),
        counter,
        createWriteStream(partPath, { flags: 'wx' }),
        { signal: controller.signal },
      );
      clearTimeout(watchdog);
      clearTimeout(startWatchdog);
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
      await rename(partPath, destPath);
    } catch (error) {
      clearTimeout(watchdog);
      clearTimeout(startWatchdog);
      await rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (!stalled) throw error;
    throw Object.assign(new Error('附件下载超时:网络长时间没有响应。'), {
      code: 'OSS_DOWNLOAD_STALLED',
    });
  } finally {
    clearTimeout(watchdog);
    clearTimeout(startWatchdog);
    signal?.removeEventListener('abort', forwardAbort);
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
    log.debug(`removed key=${key}`);
  } catch (err) {
    log.warn(`removeRemote failed key=${key}: ${String(err)}`);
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
};

return { uploadLocalFile, uploadBuffer, downloadToBuffer, openMediaStream, downloadToFile, removeRemote, __testing };
}
