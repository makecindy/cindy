import fs from 'node:fs';
import path from 'node:path';
import type * as Lark from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';

import type { IMAttachment } from '../types.js';
import { getHost, getLog } from './moduleScope.js';
import { audioVideoMimeOf, classifyInboundAttachment, type InboundKind } from '../inboundKind.js';
import {
  AttachmentOversizeError,
  AttachmentTimeoutError,
  contentLengthFromHeaders,
  destroyStreamSafely,
  isReadableStream,
  mimeFromHeaders,
  streamToBuffer,
} from './mediaStore.js';
import type {
  AttachmentRef,
  UnsupportedEntry,
} from './incomingContent.js';

export const MAX_FILE_SIZE = 30 * 1024 * 1024;
export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;

export interface DownloadResult {
  attachments: IMAttachment[];
  unsupported: UnsupportedEntry[];
}

export interface DownloadOptions {
  history?: boolean;
}

class StaleAccountError extends Error {
  constructor() {
    super('account changed during download');
  }
}

export async function downloadAttachments(
  client: Lark.Client,
  messageId: string,
  refs: AttachmentRef[],
  options: DownloadOptions = {},
): Promise<DownloadResult> {
  const log = getLog();
  const attachments: IMAttachment[] = [];
  const unsupported: UnsupportedEntry[] = [];
  const scope = getHost().accountScope;
  const accountToken = scope?.capture();
  const ctx: DownloadContext = {
    history: options.history === true,
    assertAccountCurrent: () => {
      if (scope && !scope.isCurrent(accountToken)) throw new StaleAccountError();
    },
    discards: [],
  };

  for (const ref of refs) {
    if (scope && !scope.isCurrent(accountToken)) break;
    try {
      const one = await downloadOne(client, ref.messageId ?? messageId, ref, ctx);
      if ('attachment' in one) attachments.push(one.attachment);
      else unsupported.push(one.unsupported);
    } catch (err) {
      if (err instanceof StaleAccountError) break;
      const msg = err instanceof Error ? err.message : String(err);
      const label =
        ref.kind === 'file'
          ? `下载失败 ${ref.fileName}（${msg}）`
          : `图片下载失败（${msg}）`;
      log.error('[feishu/attachmentDownloader] download failed:', err);
      unsupported.push({ type: `download_failed:${ref.kind}`, label });
    }
  }

  if (scope && !scope.isCurrent(accountToken)) {
    await Promise.all(ctx.discards.map((discard) => discard().catch(() => undefined)));
    return {
      attachments: [],
      unsupported: refs.map((ref) => ({
        type: `download_failed:${ref.kind}`,
        label: `${ref.kind === 'file' ? ref.fileName : '图片'} 下载已取消（账号已切换）`,
      })),
    };
  }
  return { attachments, unsupported };
}

interface DownloadContext {
  history: boolean;
  assertAccountCurrent: () => void;
  discards: Array<() => Promise<void>>;
}

async function keepIfAccountCurrent<T>(
  ctx: DownloadContext,
  written: T,
  discard: (() => Promise<void>) | undefined,
): Promise<T> {
  try {
    ctx.assertAccountCurrent();
  } catch (err) {
    await discard?.().catch(() => undefined);
    throw err;
  }
  if (discard) ctx.discards.push(discard);
  return written;
}

type SingleResult =
  | { attachment: IMAttachment }
  | { unsupported: UnsupportedEntry };

async function downloadOne(
  client: Lark.Client,
  messageId: string,
  ref: AttachmentRef,
  ctx: DownloadContext,
): Promise<SingleResult> {
  const host = getHost();
  const label = ref.kind === 'file' ? ref.fileName : '图片';

  if (ref.kind === 'image') {
    const media = host.media;
    if (!media) return { unsupported: { type: 'image', label } };
    try {
      const cached = ctx.history ? null : await media.getCachedImage('feishu', ref.imageKey);
      if (cached) {
        ctx.assertAccountCurrent();
        const cachedOversize = oversizeEntry(label, fs.statSync(cached.absPath).size);
        if (cachedOversize) return { unsupported: cachedOversize };
        return {
          attachment: {
            kind: 'image',
            absPath: cached.absPath,
            originalName: `${ref.imageKey}${path.extname(cached.absPath)}`,
            mimeType: cached.mimeType,
            url: cached.url,
          },
        };
      }
    } catch (err) {
      if (err instanceof StaleAccountError) throw err;
    }
    ctx.assertAccountCurrent();
    let fetched: { buffer: Buffer; mimeType: string };
    try {
      fetched = await fetchMessageResource(client, messageId, ref.imageKey, 'image');
    } catch (err) {
      if (err instanceof AttachmentOversizeError) {
        return { unsupported: oversizeEntryFromError(label, err) };
      }
      throw err;
    }
    ctx.assertAccountCurrent();
    const { buffer, mimeType } = fetched;
    const oversize = oversizeEntry(label, buffer.byteLength);
    if (oversize) return { unsupported: oversize };
    return storeImage(ctx, media, ref.imageKey, buffer, mimeType.toLowerCase(), label, (absPath) =>
      `${ref.imageKey}${path.extname(absPath)}`,
    );
  }

  const canStore = (kind: InboundKind['kind']): boolean =>
    kind === 'image' ? Boolean(host.media) : kind === 'av' ? Boolean(host.media?.cacheMedia) : Boolean(host.files);
  const unsupportedType = (kind: InboundKind['kind']): string =>
    kind === 'image' ? 'image' : kind === 'av' ? 'media' : 'file';
  const byName = ref.video ? 'av' : classifyInboundAttachment(undefined, ref.fileName).kind;
  if (!canStore(byName)) return { unsupported: { type: unsupportedType(byName), label } };
  if (ref.fileSize !== undefined && ref.fileSize > MAX_FILE_SIZE) {
    return { unsupported: oversizeEntry(label, ref.fileSize)! };
  }
  ctx.assertAccountCurrent();
  let fetched: { buffer: Buffer; mimeType: string };
  try {
    fetched = await fetchMessageResource(client, messageId, ref.fileKey, 'file');
  } catch (err) {
    if (err instanceof AttachmentOversizeError) {
      return { unsupported: oversizeEntryFromError(label, err) };
    }
    throw err;
  }
  ctx.assertAccountCurrent();
  const { buffer, mimeType } = fetched;
  const oversize = oversizeEntry(label, buffer.byteLength);
  if (oversize) return { unsupported: oversize };
  const classified: InboundKind = ref.video
    ? { kind: 'av', mimeType: audioVideoMimeOf(mimeType, ref.fileName) ?? 'video/mp4' }
    : classifyInboundAttachment(mimeType, ref.fileName);
  if (!canStore(classified.kind)) return { unsupported: { type: unsupportedType(classified.kind), label } };

  if (classified.kind === 'image') {
    return storeImage(ctx, host.media!, ref.fileKey, buffer, classified.mimeType, label, () => ref.fileName);
  }

  if (classified.kind === 'av') {
    const cacheMedia = host.media?.cacheMedia;
    const avMime = classified.mimeType;
    if (cacheMedia) {
      try {
        ctx.assertAccountCurrent();
        const written = await cacheMedia({ integration: 'feishu', token: ref.fileKey, buffer, mimeType: avMime });
        const stored = await keepIfAccountCurrent(ctx, written, written.discard);
        return {
          attachment: {
            kind: 'file',
            absPath: stored.absPath,
            originalName: ref.fileName,
            mimeType: stored.mimeType,
            url: stored.url,
          },
        };
      } catch (err) {
        if (err instanceof StaleAccountError) throw err;
      }
    }
    return { unsupported: { type: 'media', label } };
  }

  ctx.assertAccountCurrent();
  const written = await host.files!.stage({ integration: 'feishu', buffer, fileName: ref.fileName });
  const staged = await keepIfAccountCurrent(ctx, written, written.discard);
  return {
    attachment: { kind: 'file', absPath: staged.absPath, originalName: ref.fileName, mimeType: classified.mimeType },
  };
}

async function storeImage(
  ctx: DownloadContext,
  media: NonNullable<ReturnType<typeof getHost>['media']>,
  token: string,
  buffer: Buffer,
  mime: string,
  label: string,
  originalNameOf: (absPath: string) => string,
): Promise<SingleResult> {
  ctx.assertAccountCurrent();
  let written: Awaited<ReturnType<typeof media.cacheImage>>;
  try {
    written = await media.cacheImage({ integration: 'feishu', token, buffer, mimeType: mime, staging: true });
  } catch {
    return { unsupported: { type: 'image', label: `不支持的图片格式（${label}）` } };
  }
  const put = await keepIfAccountCurrent(ctx, written, written.discard);
  return {
    attachment: {
      kind: 'image',
      absPath: put.absPath,
      originalName: originalNameOf(put.absPath),
      mimeType: put.mimeType ?? mime,
      url: put.url,
    },
  };
}

function oversizeEntry(name: string, bytes: number): UnsupportedEntry | null {
  if (bytes <= MAX_FILE_SIZE) return null;
  const sizeMb = (bytes / 1024 / 1024).toFixed(1);
  return { type: 'oversize', label: `${name} 超过 30MB（实际 ${sizeMb}MB）` };
}

function oversizeEntryFromError(name: string, err: AttachmentOversizeError): UnsupportedEntry {
  if (err.exact) {
    return oversizeEntry(name, err.actualBytes) ?? { type: 'oversize', label: `${name} 超过 30MB` };
  }
  return { type: 'oversize', label: `${name} 超过 30MB` };
}

interface LarkMessageResourceResponse {
  getReadableStream(): Readable;
  headers?: Record<string, unknown>;
}

interface CancellableLarkClient {
  request?: (payload: {
    url: string;
    method: 'GET';
    params: { type: 'image' | 'file' };
    responseType: 'stream';
    $return_headers: true;
    signal: AbortSignal;
    timeout: number;
  }) => Promise<unknown>;
}

function normalizeResourceResponse(raw: unknown): LarkMessageResourceResponse {
  if (isReadableStream(raw)) {
    const stream = raw as Readable;
    return { getReadableStream: () => stream };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as {
      getReadableStream?: () => Readable;
      data?: unknown;
      headers?: Record<string, unknown>;
    };
    if (typeof obj.getReadableStream === 'function') {
      return {
        getReadableStream: () => obj.getReadableStream!(),
        headers: obj.headers,
      };
    }
    if (isReadableStream(obj.data)) {
      const stream = obj.data as Readable;
      return {
        getReadableStream: () => stream,
        headers: obj.headers,
      };
    }
  }
  throw new Error('unexpected message resource response');
}

function destroyRawResourceResponse(raw: unknown): void {
  try {
    const normalized = normalizeResourceResponse(raw);
    destroyStreamSafely(normalized.getReadableStream());
  } catch {
    return;
  }
}

function destroyResponseStream(res: LarkMessageResourceResponse): void {
  try {
    destroyStreamSafely(res.getReadableStream());
  } catch {
    return;
  }
}

function destroyErrorResponseStream(err: unknown): void {
  if (!err || typeof err !== 'object') return;
  const responseData = (err as { response?: { data?: unknown } }).response?.data;
  if (isReadableStream(responseData)) {
    destroyStreamSafely(responseData);
  }
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  options: {
    onTimeout?: (err: AttachmentTimeoutError) => void;
    onLateResolve?: (value: T) => void;
    onLateReject?: (err: unknown) => void;
  } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new AttachmentTimeoutError(timeoutMs);
      options.onTimeout?.(err);
      reject(err);
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    promise.then(
      (value) => {
        if (settled) {
          options.onLateResolve?.(value);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) {
          options.onLateReject?.(err);
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function fetchMessageResource(
  client: Lark.Client,
  messageId: string,
  fileKey: string,
  type: 'image' | 'file',
): Promise<{ buffer: Buffer; mimeType: string }> {
  const deadlineAt = Date.now() + ATTACHMENT_DOWNLOAD_TIMEOUT_MS;
  const controller = new AbortController();
  const cancellable = client as unknown as CancellableLarkClient;
  const requestPromise =
    typeof cancellable.request === 'function'
      ? cancellable.request({
          url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`,
          method: 'GET',
          params: { type },
          responseType: 'stream',
          $return_headers: true,
          signal: controller.signal,
          timeout: ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
        })
      : (client.im.v1.messageResource.get({
          path: { message_id: messageId, file_key: fileKey },
          params: { type },
        }) as unknown as Promise<unknown>);

  let rawRes: unknown;
  try {
    rawRes = await raceWithTimeout(requestPromise, ATTACHMENT_DOWNLOAD_TIMEOUT_MS, {
      onTimeout: (err) => controller.abort(err),
      onLateResolve: destroyRawResourceResponse,
      onLateReject: destroyErrorResponseStream,
    });
  } catch (err) {
    destroyErrorResponseStream(err);
    throw err;
  }

  const res = normalizeResourceResponse(rawRes);
  const declaredLength = contentLengthFromHeaders(res.headers);
  if (declaredLength !== undefined && declaredLength > MAX_FILE_SIZE) {
    const oversizeErr = new AttachmentOversizeError(MAX_FILE_SIZE, declaredLength, true);
    controller.abort(oversizeErr);
    destroyResponseStream(res);
    throw oversizeErr;
  }

  const remainingTimeoutMs = deadlineAt - Date.now();
  if (remainingTimeoutMs <= 0) {
    const timeoutErr = new AttachmentTimeoutError(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
    controller.abort(timeoutErr);
    destroyResponseStream(res);
    throw timeoutErr;
  }

  try {
    const buffer = await streamToBuffer(res.getReadableStream(), {
      maxBytes: MAX_FILE_SIZE,
      timeoutMs: remainingTimeoutMs,
    });
    const mimeType = mimeFromHeaders(res.headers);
    return { buffer, mimeType };
  } catch (err) {
    if (err instanceof AttachmentTimeoutError || err instanceof AttachmentOversizeError) {
      controller.abort(err);
    }
    throw err;
  }
}
