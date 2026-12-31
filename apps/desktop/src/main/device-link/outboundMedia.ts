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
import { recordMediaUploadDiagnostic, type MediaUploadCancelSource } from '../log-upload/diagnosticSink';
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
import { localSourceMissingMessage } from '../../shared/attachmentSafety';
import { createSourceFileAccessError, isMissingSourceFileError, isSourceFileAccessError } from './sourceFileError';
import {
  onSourceFileAccessDiscard,
  readWithSourceFileAccessRecovery,
  sourceFileAccessTransferOptions,
} from './sourceFileAccessRecovery';

const log = createLogger('device-link:outboundMedia');

const MESSAGE_SHAPE_CHANNELS = new Set(['maker:send', 'maker:steer']);
const QUEUED_SHAPE_CHANNELS = new Set(['maker:input:enqueue', 'maker:input:steer']);
const MAX_CONCURRENT_UPLOADS = 4;
const MAX_CONCURRENT_LARGE_UPLOADS = 2;
const LARGE_UPLOAD_BYTES = 10 * 1024 * 1024;
const MISSING_SIBLING_CHECK_MS = 1_000;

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
  size?: unknown;
}

interface BatchUploadContext {
  signal?: AbortSignal;
  onDiscard?: (cleanup: () => void) => void;
  cancelledBy?: () => MediaUploadCancelSource | undefined;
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

function resolvedRefMimeType(ref: string): string | undefined {
  const parsed = parseAttachmentOssRef(ref) ?? parsePeerAttachmentRef(ref);
  return typeof parsed?.mimeType === 'string' && parsed.mimeType ? parsed.mimeType : undefined;
}

async function uploadAttachment(
  src: AttachmentSource,
  batchContext?: BatchUploadContext,
): Promise<string> {
  const mimeType = typeof src.mimeType === 'string' ? src.mimeType : undefined;
  const originalName =
    typeof src.originalName === 'string' && src.originalName
      ? src.originalName
      : typeof src.name === 'string' && src.name
        ? src.name
        : undefined;
  const transferOptions = () => {
    const base = sourceFileAccessTransferOptions();
    return batchContext?.signal ? { ...base, signal: batchContext.signal } : base;
  };

  const direct = async (source: string | Buffer, contentType?: string) => {
    const context = peerUploadContext.getStore();
    if (!context || sharedTaskMediaId()) return null;
    const effectiveMime = contentType ?? mimeOf(typeof source === 'string' ? path.extname(source).slice(1).toLowerCase() : 'bin');
    const transfer = transferOptions();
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
    const cleanup = () => { void removeRemote(uploaded.key); };
    if (!onSourceFileAccessDiscard(cleanup)) batchContext?.onDiscard?.(cleanup);
    sourceFileAccessTransferOptions().assertCurrent?.();
    const ref = await retain(source, buildUploadedAttachmentRef(uploaded, originalName));
    sourceFileAccessTransferOptions().assertCurrent?.();
    return ref;
  };
  const bufferRef = async (bytes: Buffer, options: Parameters<typeof uploadBuffer>[1]) => {
    const peerRef = await direct(bytes, options?.contentType);
    return peerRef ? retain(bytes, peerRef) : retainUpload(bytes,
      await uploadBuffer(bytes, { ...options, ...transferOptions() }));
  };
  const fileRef = async (file: string, options: Parameters<typeof uploadLocalFile>[1]) => {
    try {
      return await readWithSourceFileAccessRecovery(file, async () => {
        const peerRef = await direct(file, options?.contentType);
        if (peerRef) return retain(file, peerRef);
        return retainUpload(file, await uploadLocalFile(file, { ...options, ...transferOptions() }));
      }, batchContext?.signal);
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
  inFlight?: Map<string, Promise<string>>,
  batchContext?: BatchUploadContext,
): Promise<string> {
  const key = sourceRefKey(src);
  if (key) {
    const cached = refMap.get(key);
    if (cached) return cached;
    const pending = inFlight?.get(key);
    if (pending) return pending;
  }
  const work = (async () => {
    try {
      const ref = await uploadAttachment(src, batchContext);
      if (key) refMap.set(key, ref);
      return ref;
    } catch (error) {
      recordMediaUploadDiagnostic({
        error,
        mediaType: (src as { type?: unknown }).type === 'image' ? 'image' : 'file',
        sizeBytes: attachmentSizeHint(src),
        cancelledBy: uploadCancelSource(error, batchContext),
      });
      throw error;
    } finally {
      if (key) inFlight?.delete(key);
    }
  })();
  if (key) inFlight?.set(key, work);
  return work;
}

function uploadCancelSource(
  error: unknown,
  batchContext: BatchUploadContext | undefined,
): MediaUploadCancelSource | undefined {
  try {
    const signal = batchContext?.signal ?? sourceFileAccessTransferOptions().signal;
    if (!signal?.aborted || !isSignalCancellation(error, signal.reason, 0)) return undefined;
    return batchContext ? batchContext.cancelledBy?.() : 'sender';
  } catch {
    return undefined;
  }
}

function isSignalCancellation(error: unknown, reason: unknown, depth: number): boolean {
  if (depth > 3 || error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  if (error === reason) return true;
  const candidate = error as { message?: unknown; cause?: unknown };
  if (typeof candidate.message === 'string'
    && candidate.message.replace(/^\[[A-Z0-9_]+\]\s+/, '').trim() === 'UPLOAD_CANCELLED') return true;
  return isSignalCancellation(candidate.cause, reason, depth + 1);
}

function attachmentSizeHint(src: AttachmentSource): number | undefined {
  if (typeof src.size === 'number' && Number.isFinite(src.size) && src.size > 0) {
    return src.size;
  }
  if (typeof src.base64 !== 'string' || !src.base64) return undefined;
  return Math.floor((src.base64.length * 3) / 4);
}

function localSourcePath(src: AttachmentSource): string | null {
  const ref = sourceRefKey(src);
  if (!ref || src.base64 || ref.startsWith('clipboard://') || parseAttachmentOssRef(ref) || parsePeerAttachmentRef(ref)) {
    return null;
  }
  try {
    if (ref.startsWith('xdt-image://')) return imageCacheStore.resolveSafe(ref).absPath;
    if (ref.startsWith('cindy-media://')) return cindyMediaBlobStore.resolveSafe(ref).absPath;
    return ref;
  } catch {
    return null;
  }
}

async function describeMissingSources(
  error: unknown,
  entries: ReadonlyArray<{ index: number; src: AttachmentSource }>,
): Promise<unknown> {
  const sources = entries.map(({ index, src }) => ({ index, file: localSourcePath(src) }));
  if (!sources.some(({ file }) => file !== null && isMissingSourceFileError(error, file))) return error;
  const missing = await Promise.all(sources.map(async ({ file }) => file !== null
    && (isMissingSourceFileError(error, file) || await Promise.race([
      fsp.stat(file).then(() => false, (failure) => isMissingSourceFileError(failure, file)),
      new Promise<boolean>((resolve) => { setTimeout(resolve, MISSING_SIBLING_CHECK_MS, false).unref(); }),
    ]))));
  return new Error(localSourceMissingMessage(sources.filter((_, i) => missing[i]).map(({ index }) => index)));
}

async function isLargeUploadSource(src: AttachmentSource): Promise<boolean> {
  const diskPath = localSourcePath(src);
  if (diskPath === null) return false;
  try {
    const st = await fsp.stat(diskPath);
    return st.size > LARGE_UPLOAD_BYTES;
  } catch {
    return false;
  }
}

async function runAttachmentBatch<T>(
  items: readonly T[],
  getSource: (item: T) => AttachmentSource,
  refMap: Map<string, string>,
): Promise<string[]> {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [await uploadAttachmentOnce(getSource(items[0]!), refMap)];
  }

  const results: string[] = new Array(items.length);
  const uniqueJobs: Array<{ src: AttachmentSource; indices: number[]; large: boolean }> = [];
  const jobByKey = new Map<string, { src: AttachmentSource; indices: number[]; large: boolean }>();

  for (let i = 0; i < items.length; i++) {
    const src = getSource(items[i]!);
    const key = sourceRefKey(src);
    if (key) {
      const cached = refMap.get(key);
      if (cached) {
        results[i] = cached;
        continue;
      }
      const existingJob = jobByKey.get(key);
      if (existingJob) {
        existingJob.indices.push(i);
        continue;
      }
      const job = { src, indices: [i], large: false };
      jobByKey.set(key, job);
      uniqueJobs.push(job);
    } else {
      uniqueJobs.push({ src, indices: [i], large: false });
    }
  }

  if (uniqueJobs.length === 0) return results;
  if (uniqueJobs.length === 1) {
    const job = uniqueJobs[0]!;
    const ref = await uploadAttachmentOnce(job.src, refMap);
    for (const idx of job.indices) results[idx] = ref;
    return results;
  }

  const parentSignal = sourceFileAccessTransferOptions().signal;
  const batchController = new AbortController();
  let abortSource: MediaUploadCancelSource | 'probe' | undefined;
  const onParentAbort = () => {
    abortSource ??= 'sender';
    batchController.abort(parentSignal?.reason);
  };
  if (parentSignal?.aborted) onParentAbort();
  else parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  const batchDiscards: Array<() => void> = [];
  const batchContext: BatchUploadContext = {
    signal: batchController.signal,
    onDiscard: (cleanup) => { batchDiscards.push(cleanup); },
    cancelledBy: () => (abortSource === 'probe' ? undefined : abortSource),
  };
  const inFlight = new Map<string, Promise<string>>();

  const pending: typeof uniqueJobs = [];
  const probes: Array<{ job: typeof uniqueJobs[number]; large?: boolean }> = [];
  for (const job of uniqueJobs) {
    const size = attachmentSizeHint(job.src);
    if (size === undefined) {
      probes.push({ job });
    } else {
      job.large = size > LARGE_UPLOAD_BYTES;
      pending.push(job);
    }
  }
  let nextProbe = 0;
  let onAbort: (() => void) | undefined;
  let activeTotal = 0;
  let activeLarge = 0;
  let hasFailed = false;
  let firstError: unknown;

  try {
    await new Promise<void>((resolve) => {
      const pump = () => {
        if (batchController.signal.aborted) {
          if (activeTotal === 0) resolve();
          return;
        }
        while (!batchController.signal.aborted && activeTotal < MAX_CONCURRENT_UPLOADS && pending.length > 0) {
          const nextIdx = pending.findIndex(
            (job) => !job.large || activeLarge < MAX_CONCURRENT_LARGE_UPLOADS,
          );
          if (nextIdx === -1) break;
          const [job] = pending.splice(nextIdx, 1);
          if (!job) break;
          activeTotal += 1;
          if (job.large) activeLarge += 1;
          void uploadAttachmentOnce(job.src, refMap, inFlight, batchContext)
            .then((ref) => {
              for (const idx of job.indices) results[idx] = ref;
            })
            .catch((error) => {
              if (!hasFailed) {
                hasFailed = true;
                firstError = error;
                abortSource ??= 'sibling_failure';
                batchController.abort();
              }
            })
            .finally(() => {
              activeTotal -= 1;
              if (job.large) activeLarge -= 1;
              pump();
            });
        }
        if (activeTotal === 0 && pending.length === 0 && nextProbe === probes.length) {
          resolve();
        }
      };
      if (batchController.signal.aborted) {
        resolve();
        return;
      }
      onAbort = pump;
      batchController.signal.addEventListener('abort', onAbort, { once: true });
      for (const probe of probes) {
        void isLargeUploadSource(probe.job.src).then((large) => {
          if (batchController.signal.aborted) return;
          probe.large = large;
          while (probes[nextProbe]?.large !== undefined) {
            const ready = probes[nextProbe++]!;
            ready.job.large = ready.large === true;
            pending.push(ready.job);
          }
          pump();
        }, (error) => {
          if (!batchController.signal.aborted) {
            abortSource ??= 'probe';
            batchController.abort(error);
          }
        });
      }
      pump();
    });
  } finally {
    if (onAbort) batchController.signal.removeEventListener('abort', onAbort);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }

  if (batchController.signal.aborted) {
    for (const cleanup of batchDiscards) cleanup();
    if (hasFailed) throw firstError;
    throw batchController.signal.reason;
  }

  return results;
}

async function rewriteMessage(
  message: unknown,
  refMap: Map<string, string> = new Map(),
): Promise<unknown> {
  if (!message || typeof message !== 'object') return message;
  const m = message as { type?: unknown; content?: unknown };
  if (m.type !== 'user' || !Array.isArray(m.content)) return message;
  const content: unknown[] = new Array(m.content.length);
  const uploadEntries: Array<{ index: number; raw: AttachmentSource & { type: string } }> = [];
  for (let i = 0; i < m.content.length; i++) {
    const raw = m.content[i];
    if (isAttachmentBlock(raw)) {
      if ((raw as { remoteMaterializedOnTarget?: unknown }).remoteMaterializedOnTarget === true) {
        const cleaned = { ...(raw as unknown as Record<string, unknown>) };
        delete cleaned.remoteMaterializedOnTarget;
        content[i] = cleaned;
        continue;
      }
      uploadEntries.push({ index: i, raw });
    } else {
      content[i] = raw;
    }
  }
  const refs = await runAttachmentBatch(uploadEntries, (entry) => entry.raw, refMap);
  for (let i = 0; i < uploadEntries.length; i++) {
    const { index, raw } = uploadEntries[i]!;
    const ref = refs[i]!;
    const originalName =
      typeof raw.originalName === 'string' && raw.originalName
        ? raw.originalName
        : typeof raw.name === 'string' && raw.name
          ? raw.name
          : undefined;
    const uploadedMimeType = resolvedRefMimeType(ref);
    content[index] = {
      type: raw.type,
      path: ref,
      mimeType: uploadedMimeType ?? raw.mimeType,
      ...(originalName ? { originalName } : {}),
    };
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
          const uploadedMimeType = resolvedRefMimeType(ref);
          return {
            ...(im as object),
            url: ref,
            ...(uploadedMimeType && (im as { mimeType?: unknown }).mimeType !== undefined
              ? { mimeType: uploadedMimeType }
              : {}),
            ...persistedIntegrityFields(ref),
          };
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
  const files: unknown[] = new Array(it.files.length);
  const uploadEntries: Array<{ index: number; src: AttachmentSource; raw: object }> = [];

  for (let i = 0; i < it.files.length; i++) {
    const f = it.files[i];
    if (
      f &&
      typeof f === 'object' &&
      (f as { remoteMaterializedOnTarget?: unknown }).remoteMaterializedOnTarget === true
    ) {
      const cleaned = { ...(f as Record<string, unknown>) };
      delete cleaned.remoteMaterializedOnTarget;
      files[i] = cleaned;
      continue;
    }
    if (f && typeof f === 'object' && existing.has(sourceRefKey(f as AttachmentSource))) {
      files[i] = f;
      continue;
    }
    if (
      f &&
      typeof f === 'object' &&
      ((f as AttachmentSource).url ||
        (f as AttachmentSource).path ||
        (f as AttachmentSource).base64)
    ) {
      uploadEntries.push({ index: i, src: f as AttachmentSource, raw: f as object });
    } else {
      files[i] = f;
    }
  }

  const refs = await runAttachmentBatch(uploadEntries, (entry) => entry.src, refMap)
    .catch(async (error) => { throw await describeMissingSources(error, uploadEntries); });
  for (let i = 0; i < uploadEntries.length; i++) {
    const { index, raw } = uploadEntries[i]!;
    const ref = refs[i]!;
    const uploadedMimeType = resolvedRefMimeType(ref);
    files[index] = {
      ...raw,
      url: ref,
      path: ref,
      ...(uploadedMimeType ? { mimeType: uploadedMimeType } : {}),
      base64: undefined,
      ...persistedIntegrityFields(ref),
    };
  }

  const persistedContent =
    typeof it.persistedContent === 'string'
      ? rewritePersistedContent(it.persistedContent, refMap)
      : it.persistedContent;

  return { ...(it as object), files, persistedContent };
}

async function uploadDraftAttachment(src: AttachmentSource, signal?: AbortSignal): Promise<string> {
  if (!signal) return uploadAttachment(src);
  const discards: Array<() => void> = [];
  try {
    signal.throwIfAborted();
    const ref = await uploadAttachment(src, { signal, onDiscard: (cleanup) => { discards.push(cleanup); } });
    signal.throwIfAborted();
    return ref;
  } catch (error) {
    for (const cleanup of discards) cleanup();
    throw error;
  }
}

export async function rewriteOutboundMedia(channel: string, args: unknown[], existing: ReadonlySet<string> = new Set(), signal?: AbortSignal): Promise<unknown[]> {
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
        if (src.remoteMaterializedOnTarget === true) {
          const nextAtt: Record<string, unknown> = { ...src };
          delete nextAtt.remoteMaterializedOnTarget;
          return [{ ...(mutation as Record<string, unknown>), attachment: nextAtt }, ...args.slice(1)];
        }
        if (!src.remoteRef && (src.mediaUrl || src.stagedPath || src.path)) {
          const ref = await uploadDraftAttachment({
            url: src.mediaUrl,
            path: src.stagedPath ?? src.path,
            name: src.name,
            originalName: src.originalName,
            mimeType: src.mimeType,
          }, signal);
          const uploadedMimeType = resolvedRefMimeType(ref);
          const nextAtt: Record<string, unknown> = {
            ...src,
            ...(uploadedMimeType ? { mimeType: uploadedMimeType } : {}),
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
  MAX_CONCURRENT_UPLOADS,
  MAX_CONCURRENT_LARGE_UPLOADS,
  LARGE_UPLOAD_BYTES,
};
