import fs from 'node:fs';
import path from 'node:path';
import type * as Lark from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';

import type { IMAttachment } from '../types.js';
import { getHost, getLog } from './moduleScope.js';
import { audioVideoMimeOf, classifyInboundAttachment, type InboundKind } from '../inboundKind.js';
import { mimeFromHeaders, streamToBuffer, VideoSizeLimitError } from './mediaStore.js';
import type {
  AttachmentRef,
  UnsupportedEntry,
} from './incomingContent.js';

export const MAX_FILE_SIZE = 30 * 1024 * 1024;

export interface DownloadResult {
  attachments: IMAttachment[];
  unsupported: UnsupportedEntry[];
}

export interface DownloadOptions {
  history?: boolean;
  isCurrent?: () => boolean;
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
  const current = () => (!scope || scope.isCurrent(accountToken)) && options.isCurrent?.() !== false;
  const ctx: DownloadContext = {
    history: options.history === true,
    assertAccountCurrent: () => {
      if (!current()) throw new StaleAccountError();
    },
    discards: [],
  };

  for (const ref of refs) {
    if (!current()) break;
    try {
      const one = await downloadOne(client, ref.messageId ?? messageId, ref, ctx);
      if ('attachment' in one) attachments.push(one.attachment);
      else unsupported.push(one.unsupported);
    } catch (err) {
      if (err instanceof VideoSizeLimitError) {
        unsupported.push({ type: 'oversize', label: '视频超过 30 MB' });
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const label =
        ref.kind === 'file'
          ? `下载失败 ${ref.fileName}（${msg}）`
          : `图片下载失败（${msg}）`;
      log.error('[feishu/attachmentDownloader] download failed:', err);
      unsupported.push({ type: `download_failed:${ref.kind}`, label });
    }
  }

  if (!current()) {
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
    } catch {
    }
    ctx.assertAccountCurrent();
    const { buffer, mimeType } = await fetchMessageResource(client, messageId, ref.imageKey, 'image');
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
  const { buffer, mimeType } = await fetchMessageResource(client, messageId, ref.fileKey, 'file', ref.video);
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

async function fetchMessageResource(
  client: Lark.Client,
  messageId: string,
  fileKey: string,
  type: 'image' | 'file',
  video?: boolean,
): Promise<{ buffer: Buffer; mimeType: string }> {
  const res = (await client.im.v1.messageResource.get({
    path: { message_id: messageId, file_key: fileKey },
    params: { type },
  })) as unknown as {
    getReadableStream(): Readable;
    headers?: Record<string, unknown>;
  };

  const buffer = await streamToBuffer(res.getReadableStream(), video ? MAX_FILE_SIZE : undefined);
  const mimeType = mimeFromHeaders(res.headers);
  return { buffer, mimeType };
}
