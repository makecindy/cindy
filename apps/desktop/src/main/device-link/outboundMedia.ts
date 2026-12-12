import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  buildPeerAttachmentRef,
  parsePeerAttachmentRef,
} from '@cindy/device-link';
type PeerUpload = (source: string | Buffer, mimeType?: string, signal?: AbortSignal) => Promise<string | null>;
type RetainSentImage = (source: string | Buffer, ref: string) => Promise<void>;
const peerUploadContext = new AsyncLocalStorage<{ upload: PeerUpload; retain?: RetainSentImage }>();
export function withPeerAttachmentUpload<T>(upload: PeerUpload, operation: () => Promise<T>, retain?: RetainSentImage) {
  return peerUploadContext.run({ upload, retain }, operation);
}

import { createLogger } from '../logger';
import { recordMediaUploadDiagnostic } from '../log-upload/diagnosticSink';
import * as imageCacheStore from '../imageCacheStore.desktop';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.desktop';
import { uploadLocalFile, uploadBuffer, removeRemote, mimeOf, type UploadResult } from './mediaTransfer.desktop';
import { sharedTaskMediaId } from './sharedTaskMediaContext.js';
import {
  OUTBOUND_IMAGE_INPUT_MAX_BYTES,
  compressOutboundImage,
  mayCompressOutboundImage,
} from './outboundImageCompress';
import { buildLegacyAttachmentOssRef, parseAttachmentOssRef } from '../../shared/attachmentOssRef';
import { readStartReviewRequest } from '../maker-ipc/reviewStartHandler.js';
import { withPreparedOutboundReview } from '../maker-ipc/reviewOutboundInput.js';
import { createSourceFileAccessError, isSourceFileAccessError } from './sourceFileError';
import { readWithSourceFileAccessRecovery, sourceFileAccessTransferOptions, onSourceFileAccessDiscard } from './sourceFileAccessRecovery';

const log = createLogger('device-link:outboundMedia');

const MESSAGE_SHAPE_CHANNELS = new Set(['maker:send', 'maker:steer']);
const QUEUED_SHAPE_CHANNELS = new Set(['maker:input:enqueue', 'maker:input:steer']);

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

interface AttachmentSource {
  name?: unknown;
  url?: unknown;
  path?: unknown;
  base64?: unknown;
  mimeType?: unknown;
  originalName?: unknown;
  originalPath?: unknown;
}

function buildUploadedAttachmentRef(
  result: UploadResult,
  originalName: string | undefined,
): string {
  return buildLegacyAttachmentOssRef({
    ossKey: result.key,
    mimeType: result.contentType,
    originalName,
    size: result.size,
    sha256: result.sha256,
  });
}

function persistedIntegrityFields(
  ref: string,
): { size: number; sha256: string } | Record<string, never> {
  const parsed = parseAttachmentOssRef(ref) ?? parsePeerAttachmentRef(ref);
  return parsed?.size === undefined ? {} : { size: parsed.size, sha256: parsed.sha256! };
}

async function uploadAttachment(src: AttachmentSource): Promise<string> {
  const mimeType = typeof src.mimeType === 'string' ? src.mimeType : undefined;
  const originalName =
    typeof src.originalName === 'string' && src.originalName
      ? src.originalName
      : typeof src.name === 'string' && src.name
        ? src.name
        : undefined;

  const direct = async (source: string | Buffer, contentType?: string) => {
    const context = peerUploadContext.getStore();
    if (!context || sharedTaskMediaId()) return null;
    const effectiveMime = contentType ?? mimeOf(typeof source === 'string' ? path.extname(source).slice(1).toLowerCase() : 'bin');
    const transfer = sourceFileAccessTransferOptions();
    transfer.assertCurrent?.();
    const result = await context.upload(source, effectiveMime, transfer.signal);
    transfer.assertCurrent?.();
    const parsed = result && parsePeerAttachmentRef(result);
    return parsed ? buildPeerAttachmentRef({ ...parsed, originalName }) : null;
  };
  const retain = async (source: string | Buffer, ref: string) => {
    await peerUploadContext.getStore()?.retain?.(source, ref).catch(() => undefined);
    return ref;
  };
  const retainUpload = async (source: string | Buffer, uploaded: UploadResult) => {
    onSourceFileAccessDiscard(() => { void removeRemote(uploaded.key); });
    sourceFileAccessTransferOptions().assertCurrent?.();
    const ref = await retain(source, buildUploadedAttachmentRef(uploaded, originalName));
    sourceFileAccessTransferOptions().assertCurrent?.();
    return ref;
  };
  const bufferRef = async (bytes: Buffer, options: Parameters<typeof uploadBuffer>[1]) => {
    const peerRef = await direct(bytes, options?.contentType);
    return peerRef ? retain(bytes, peerRef) : retainUpload(bytes,
      await uploadBuffer(bytes, { ...options, ...sourceFileAccessTransferOptions() }));
  };
  const fileRef = async (file: string, options: Parameters<typeof uploadLocalFile>[1]) => {
    try {
      return await readWithSourceFileAccessRecovery(file, async () => {
        const peerRef = await direct(file, options?.contentType);
        if (peerRef) return retain(file, peerRef);
        return retainUpload(file, await uploadLocalFile(file, { ...options, ...sourceFileAccessTransferOptions() }));
      });
    } catch (error) {
      if (isSourceFileAccessError(error, file)) {
        throw createSourceFileAccessError();
      }
      throw error;
    }
  };

  if (typeof src.base64 === 'string' && src.base64) {
    const raw = Buffer.from(src.base64, 'base64');
    const compressed =
      raw.byteLength <= OUTBOUND_IMAGE_INPUT_MAX_BYTES
        ? await compressOutboundImage(raw, mimeType)
        : null;
    const ext = compressed?.ext ?? (mimeType && EXT_BY_MIME[mimeType]) ?? 'bin';
    return bufferRef(compressed?.bytes ?? raw, {
      ext,
      contentType: compressed?.contentType ?? mimeType,
    });
  }

  const url = typeof src.url === 'string' && src.url ? src.url : '';
  const rawPath = typeof src.path === 'string' && src.path ? src.path : '';
  const ref = url || rawPath;
  if (!ref) throw new Error('附件无可用来源(url/path/base64 皆空)');
  if (parseAttachmentOssRef(ref) || parsePeerAttachmentRef(ref)) return ref;
  if (ref.startsWith('clipboard://')) throw new Error('附件为 clipboard 占位,无字节');

  if (ref.startsWith('xdt-image://')) {
    const resolved = imageCacheStore.resolveSafe(ref);
    const effectiveMime = mimeType ?? resolved.mimeType;
    const originalPath =
      typeof src.originalPath === 'string' && src.originalPath ? src.originalPath : '';
    const explicitCandidate = originalPath || rawPath;
    const explicitFile =
      !!explicitCandidate &&
      explicitCandidate !== ref &&
      !explicitCandidate.startsWith('clipboard://') &&
      !explicitCandidate.startsWith('xdt-image://');
    let compressed: Awaited<ReturnType<typeof compressOutboundImage>> = null;
    if (!explicitFile && mayCompressOutboundImage(effectiveMime)) {
      try {
        const st = await fsp.stat(resolved.absPath);
        if (st.size > 0 && st.size <= OUTBOUND_IMAGE_INPUT_MAX_BYTES) {
          compressed = await compressOutboundImage(
            await fsp.readFile(resolved.absPath),
            effectiveMime,
          );
        }
      } catch {
      }
    }
    if (compressed) {
      return bufferRef(compressed.bytes, {
        ext: compressed.ext,
        contentType: compressed.contentType,
      });
    }
    return fileRef(
      resolved.absPath,
      effectiveMime ? { contentType: effectiveMime } : {},
    );
  }

  if (ref.startsWith('cindy-media://')) {
    const resolved = cindyMediaBlobStore.resolveSafe(ref);
    const effectiveMime = mimeType ?? resolved.mimeType;
    let compressed: Awaited<ReturnType<typeof compressOutboundImage>> = null;
    if (mayCompressOutboundImage(effectiveMime)) {
      try {
        const st = await fsp.stat(resolved.absPath);
        if (st.size > 0 && st.size <= OUTBOUND_IMAGE_INPUT_MAX_BYTES) {
          compressed = await compressOutboundImage(
            await fsp.readFile(resolved.absPath),
            effectiveMime,
          );
        }
      } catch {
      }
    }
    if (compressed) {
      return bufferRef(compressed.bytes, {
        ext: compressed.ext,
        contentType: compressed.contentType,
      });
    }
    return fileRef(resolved.absPath, { contentType: effectiveMime });
  }

  return fileRef(ref, mimeType ? { contentType: mimeType } : {});
}

function isAttachmentBlock(b: unknown): b is AttachmentSource & { type: string } {
  return (
    !!b &&
    typeof b === 'object' &&
    ((b as { type?: unknown }).type === 'image' || (b as { type?: unknown }).type === 'file')
  );
}

function sourceRefKey(src: AttachmentSource): string {
  return typeof src.url === 'string' && src.url
    ? src.url
    : typeof src.path === 'string' && src.path
      ? src.path
      : '';
}

async function uploadAttachmentOnce(
  src: AttachmentSource,
  refMap: Map<string, string>,
): Promise<string> {
  const key = sourceRefKey(src);
  const cached = key ? refMap.get(key) : undefined;
  if (cached) return cached;
  let ref: string;
  try {
    ref = await uploadAttachment(src);
  } catch (error) {
    recordMediaUploadDiagnostic({
      error,
      mediaType: (src as { type?: unknown }).type === 'image' ? 'image' : 'file',
      sizeBytes: attachmentSizeHint(src),
    });
    throw error;
  }
  if (key) refMap.set(key, ref);
  return ref;
}

function attachmentSizeHint(src: AttachmentSource): number | undefined {
  if (typeof src.base64 !== 'string' || !src.base64) return undefined;
  return Math.floor((src.base64.length * 3) / 4);
}

async function rewriteMessage(
  message: unknown,
  refMap: Map<string, string> = new Map(),
): Promise<unknown> {
  if (!message || typeof message !== 'object') return message;
  const m = message as { type?: unknown; content?: unknown };
  if (m.type !== 'user' || !Array.isArray(m.content)) return message;
  const content: unknown[] = [];
  for (const raw of m.content) {
    if (isAttachmentBlock(raw)) {
      if ((raw as { remoteMaterializedOnTarget?: unknown }).remoteMaterializedOnTarget === true) {
        const cleaned = { ...(raw as unknown as Record<string, unknown>) };
        delete cleaned.remoteMaterializedOnTarget;
        content.push(cleaned);
        continue;
      }
      const ref = await uploadAttachmentOnce(raw, refMap);
      const originalName =
        typeof raw.originalName === 'string' && raw.originalName
          ? raw.originalName
          : typeof raw.name === 'string' && raw.name
            ? raw.name
            : undefined;
      content.push({
        type: raw.type,
        path: ref,
        mimeType: raw.mimeType,
        ...(originalName ? { originalName } : {}),
      });
    } else {
      content.push(raw);
    }
  }
  return { ...m, content };
}

function rewritePersistedContent(json: string, refMap: Map<string, string>): string {
  let parsed: { text?: unknown; images?: unknown; files?: unknown };
  try {
    parsed = JSON.parse(json) as typeof parsed;
  } catch {
    return json;
  }
  if (!parsed || typeof parsed !== 'object') return json;
  let changed = false;
  if (Array.isArray(parsed.images)) {
    parsed.images = parsed.images.map((im) => {
      const url = im && typeof im === 'object' ? (im as { url?: unknown }).url : undefined;
      if (typeof url === 'string') {
        const ref = refMap.get(url);
        if (ref) {
          changed = true;
          return { ...(im as object), url: ref, ...persistedIntegrityFields(ref) };
        }
      }
      return im;
    });
  }
  if (Array.isArray(parsed.files)) {
    parsed.files = parsed.files.map((fl) => {
      const p = fl && typeof fl === 'object' ? (fl as { path?: unknown }).path : undefined;
      if (typeof p === 'string') {
        const ref = refMap.get(p);
        if (ref) {
          changed = true;
          return { ...(fl as object), path: ref, ...persistedIntegrityFields(ref) };
        }
      }
      return fl;
    });
  }
  return changed ? JSON.stringify(parsed) : json;
}

async function rewriteQueued(item: unknown, existing: ReadonlySet<string> = new Set()): Promise<unknown> {
  if (!item || typeof item !== 'object') return item;
  let it = item as { files?: unknown; persistedContent?: unknown; chatMessage?: unknown };
  if (sharedTaskMediaId() && it.chatMessage && typeof it.chatMessage === 'object') {
    const preview = { ...it.chatMessage } as Record<string, unknown>;
    for (const key of ['images', 'files', 'retryFiles', 'retryMentions']) delete preview[key];
    it = { ...it, chatMessage: preview };
    item = it;
  }
  if (!Array.isArray(it.files) || it.files.length === 0) return item;

  const refMap = new Map<string, string>();

  const files: unknown[] = [];
  for (const f of it.files) {
    if (
      f &&
      typeof f === 'object' &&
      (f as { remoteMaterializedOnTarget?: unknown }).remoteMaterializedOnTarget === true
    ) {
      const cleaned = { ...(f as Record<string, unknown>) };
      delete cleaned.remoteMaterializedOnTarget;
      files.push(cleaned);
      continue;
    }
    if (f && typeof f === 'object' && existing.has(sourceRefKey(f as AttachmentSource))) {
      files.push(f);
      continue;
    }
    if (
      f &&
      typeof f === 'object' &&
      ((f as AttachmentSource).url ||
        (f as AttachmentSource).path ||
        (f as AttachmentSource).base64)
    ) {
      const ref = await uploadAttachmentOnce(f as AttachmentSource, refMap);
      files.push({
        ...(f as object),
        url: ref,
        path: ref,
        base64: undefined,
        ...persistedIntegrityFields(ref),
      });
    } else {
      files.push(f);
    }
  }

  const persistedContent =
    typeof it.persistedContent === 'string'
      ? rewritePersistedContent(it.persistedContent, refMap)
      : it.persistedContent;

  return { ...(it as object), files, persistedContent };
}

export async function rewriteOutboundMedia(channel: string, args: unknown[], existing: ReadonlySet<string> = new Set()): Promise<unknown[]> {
  if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
    const mutation = args[0];
    if (
      mutation &&
      typeof mutation === 'object' &&
      !Array.isArray(mutation) &&
      (mutation as { op?: unknown }).op === 'addAttachment'
    ) {
      const att = (mutation as { attachment?: unknown }).attachment;
      if (att && typeof att === 'object' && !Array.isArray(att)) {
        const src = att as Record<string, unknown>;
        if (!src.remoteRef && (src.mediaUrl || src.stagedPath || src.path)) {
          const ref = await uploadAttachment({
            url: src.mediaUrl,
            path: src.stagedPath ?? src.path,
            name: src.name,
            originalName: src.originalName,
            mimeType: src.mimeType,
          });
          const nextAtt: Record<string, unknown> = {
            ...src,
            remoteRef: ref,
          };
          delete nextAtt.mediaUrl;
          delete nextAtt.stagedPath;
          delete nextAtt.path;
          return [{ ...(mutation as Record<string, unknown>), attachment: nextAtt }, ...args.slice(1)];
        }
      }
    }
    return args;
  }
  if (channel === 'maker:review:start') {
    const request = readStartReviewRequest(args[0]);
    return withPreparedOutboundReview(request, async (prepared) => {
      const rewritten = await rewriteQueued({ files: prepared.attachments }) as { files: unknown[] };
      return [{ ...prepared, attachments: rewritten.files }, ...args.slice(1)];
    });
  }
  const steerOpts = args[2];
  if (
    channel === 'maker:input:steer' &&
    steerOpts &&
    typeof steerOpts === 'object' &&
    !Array.isArray(steerOpts) &&
    (steerOpts as { removeFromQueue?: unknown }).removeFromQueue === true
  ) {
    return args;
  }
  if (channel === 'maker:input:update-content') {
    const next = [...args];
    next[2] = await rewriteQueued(next[2], existing);
    log.debug(`outbound media rewritten for ${channel}`);
    return next;
  }
  const isQueued = QUEUED_SHAPE_CHANNELS.has(channel);
  const isMessage = MESSAGE_SHAPE_CHANNELS.has(channel);
  if (!isQueued && !isMessage) return args;
  const next = [...args];
  if (next[1] === undefined) return next;
  if (isQueued) {
    next[1] = await rewriteQueued(next[1]);
  } else {
    const refMap = new Map<string, string>();
    next[1] = await rewriteMessage(next[1], refMap);
    if (channel === 'maker:send') {
      const sendOpts = next[3];
      if (sendOpts && typeof sendOpts === 'object' && !Array.isArray(sendOpts)) {
        const persist = (sendOpts as { persistUserMessage?: unknown }).persistUserMessage;
        if (persist && typeof persist === 'object' && !Array.isArray(persist)) {
          const content = (persist as { content?: unknown }).content;
          if (typeof content === 'string') {
            const rewrittenContent = rewritePersistedContent(content, refMap);
            if (rewrittenContent !== content) {
              next[3] = {
                ...(sendOpts as object),
                persistUserMessage: { ...(persist as object), content: rewrittenContent },
              };
            }
          }
        }
      }
    }
  }
  log.debug(`outbound media rewritten for ${channel}`);
  return next;
}

export const __testing = {
  uploadAttachment,
  rewriteMessage,
  rewriteQueued,
  rewritePersistedContent,
  uploadAttachmentOnce,
  MESSAGE_SHAPE_CHANNELS,
  QUEUED_SHAPE_CHANNELS,
};
