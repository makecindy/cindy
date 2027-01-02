import { ChatResponseError, chatErrorDiagnostic, chatRetryDeadline, isPermanentAttachmentUploadError, rememberUploadRetryDeadline } from './chatServerErrors.js';
import { retryAfterDeadline } from '@cindy/auth-client';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { botGroupAttachmentsPath } from './botGroupWorkDir.js';
import { foregroundAttachmentName, safeAttachmentFileName } from './chatAttachmentName.js';
import type { BotGroupAttachment } from '../../shared/botGroupChat.js';
import type { ChatApi, ChatContentBlock } from './chatServerMigration.js';

export type ChatUploadAttachment = BotGroupAttachment & {
  sourceOffset?: number;
  sourcePaths?: string[];
  sourceUrl?: string;
  inlineRefKeys?: string[];
  readBytes?: () => Promise<Buffer>;
  assertCurrent?: () => void;
  omitIfUnavailable?: boolean;
};

export interface ChatMediaUploadOptions {
  reusedBlocks?: ReadonlyMap<number, ChatContentBlock>;
  onPartialUploaded?: (index: number, attachment: ChatUploadAttachment, block: ChatContentBlock, contentSha256?: string) => void;
  onPartialFailed?: (errors: readonly unknown[]) => void;
  onContentHash?: (index: number, attachment: ChatUploadAttachment, contentSha256: string) => void;
}

export const CHAT_MEDIA_MAX_BYTES = 100 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 3;
const COMPANION_BLOB_MAX_BYTES = 100 * 1024 * 1024;
const MAX_PERMANENT_FAILURES = 500;
const SAFE_MIME = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const PERMANENT_DOWNLOAD_CODES = new Set(['INVALID_MEDIA_SIZE', 'INVALID_MEDIA_IMAGE', 'INVALID_MEDIA_URL', 'MEDIA_NOT_FOUND']);

function safeMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const base = value.split(';', 1)[0]?.trim();
  return base && SAFE_MIME.test(base) ? base.toLowerCase() : undefined;
}

export function isPermanentMediaDownloadFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const tagged = (error as { permanent?: unknown }).permanent;
  if (typeof tagged === 'boolean') return tagged;
  if (PERMANENT_DOWNLOAD_CODES.has(error.message)) return true;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500
    && ![401, 403, 408, 429].includes(status)) {
    if (error instanceof ChatResponseError) {
      return error.message !== 'CONVERSATION_NOT_FOUND';
    }
    return error.message === 'MEDIA_DOWNLOAD_FAILED';
  }
  return false;
}

export interface ChatMediaPorts {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  readMedia(url: string): Promise<{ buffer: Buffer }>;
  supportedMime(mimeType: string): boolean;
  cacheGeneration(): number;
  captureCacheValidity(): () => void;
  findForegroundFile?(roomId: string, mediaId: string, size: number): BotGroupAttachment | undefined;
  persistForegroundFile?(roomId: string, mediaId: string, name: string, mimeType: string, bytes: Buffer, check: () => void): BotGroupAttachment;
  isTransientGetTransportReset(error: unknown): boolean;
  persistentImageCache(endpoint: string, roomId: string, mediaId: string, check: () => void): {
    get(size: number): Promise<{ bytes: Buffer; mimeType: string; url: string } | null>;
    put(bytes: Buffer, mimeType: string): Promise<{ mimeType: string; url: string } | null | undefined>;
  } | null;
}

export function createChatMediaCore(ports: ChatMediaPorts, api: ChatApi, current: () => boolean, endpoint: string, log?: { warn(message: string, meta?: Record<string, unknown>): void }, options: { allowLoopback?: boolean } = {}) {
  const cache = new Map<string, Promise<BotGroupAttachment>>();
  const permanentFailures = new Map<string, Error>();
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const signedUrl = (value: string) => {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && !(options.allowLoopback && url.origin === 'http://127.0.0.1:3018')) || url.username || url.password) throw new Error('INVALID_MEDIA_URL');
    return url.href;
  };
  return {
    get cacheGeneration() { return ports.cacheGeneration(); },
    companionTransfer: {
      async putBlob(url: string, type: string, bytes: Buffer) {
        check();
        const response = await ports.fetch(signedUrl(url), { method: 'PUT', redirect: 'error',
          headers: { 'Content-Type': type }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(60000) });
        if (!response.ok) throw Object.assign(new Error('MEDIA_UPLOAD_FAILED'), { status: response.status });
      },
      async getBlob(url: string, size: number) {
        check();
        if (!Number.isSafeInteger(size) || size <= 0 || size > COMPANION_BLOB_MAX_BYTES) throw new Error('INVALID_MEDIA_SIZE');
        const response = await ports.fetch(signedUrl(url), { redirect: 'error', signal: AbortSignal.timeout(60000) });
        if (!response.ok || !response.body) throw Object.assign(new Error('MEDIA_DOWNLOAD_FAILED'), response.ok ? {} : { status: response.status });
        const chunks: Uint8Array[] = []; let received = 0;
        const reader = response.body.getReader();
        try {
          for (;;) {
            const next = await reader.read(); check();
            if (next.done) break;
            received += next.value.byteLength;
            if (received > size) throw new Error('INVALID_MEDIA_SIZE');
            chunks.push(next.value);
          }
        } finally { await reader.cancel(); }
        if (received !== size) throw new Error('INVALID_MEDIA_SIZE');
        return Buffer.concat(chunks);
      },
    },
    async upload(roomId: string, source: string, attachments: ChatUploadAttachment[], actorId: string, assertCurrent?: () => void | Promise<void>, onFileOmitted?: () => void, onUploaded?: (attachment: ChatUploadAttachment, block: ChatContentBlock) => void, uploadOptions?: ChatMediaUploadOptions): Promise<ChatContentBlock[]> {
      const assertCacheCurrent = ports.captureCacheValidity();
      const checkUpload = async () => { check(); await assertCurrent?.(); check(); };
      const results: Array<PromiseSettledResult<ChatContentBlock | null>> = new Array(attachments.length);
      const contentHashes = new Map<number, string>();
      let next = 0;
      const worker = async () => {
        while (next < attachments.length) {
          const index = next++;
          const attachment = attachments[index]!;
          const reused = uploadOptions?.reusedBlocks?.get(index);
          results[index] = await (reused ? reuseOne(attachment, reused) : uploadOne(attachment, index)).then(
            value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, attachments.length) }, worker));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) {
        if (uploadOptions?.onPartialUploaded || uploadOptions?.onPartialFailed) {
          await checkUpload();
          for (const attachment of attachments) {
            attachment.assertCurrent?.();
          }
          if (uploadOptions.onPartialFailed) {
            const errors: unknown[] = [];
            for (const result of results) {
              if (result.status === 'rejected') errors.push(result.reason);
            }
            uploadOptions.onPartialFailed(errors);
          }
          if (uploadOptions.onPartialUploaded) {
            for (let index = 0; index < results.length; index += 1) {
              const result = results[index]!;
              if (result.status === 'fulfilled' && result.value) {
                uploadOptions.onPartialUploaded(index, attachments[index]!, result.value, contentHashes.get(index));
              }
            }
          }
        }
        if (failed.reason instanceof Error) {
          let deadline = 0;
          for (const result of results) {
            if (result.status === 'rejected') deadline = Math.max(deadline, chatRetryDeadline(result.reason));
          }
          if (deadline) rememberUploadRetryDeadline(failed.reason, deadline);
        }
        throw failed.reason;
      }
      const blocks: ChatContentBlock[] = [];
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index]!;
        if (result.status === 'fulfilled' && result.value) {
          onUploaded?.(attachments[index]!, result.value);
          blocks.push(result.value);
        }
      }
      return blocks;

      async function reuseOne(attachment: ChatUploadAttachment, block: ChatContentBlock): Promise<ChatContentBlock> {
        await checkUpload();
        attachment.assertCurrent?.();
        return block;
      }

      async function uploadOne(attachment: ChatUploadAttachment, index: number): Promise<ChatContentBlock | null> {
        let stage = 'read';
        const started = Date.now();
        const checkFile = async () => { await checkUpload(); attachment.assertCurrent?.(); };
        try {
          await checkFile();
          if (attachment.size > CHAT_MEDIA_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
          if (attachment.path && !attachment.readBytes) {
            const stat = await fs.stat(attachment.path); await checkFile();
            if (!stat.isFile() || stat.size > CHAT_MEDIA_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
          }
          const bytes = attachment.readBytes ? await attachment.readBytes() : attachment.url?.startsWith('cindy-media://') ? (await ports.readMedia(attachment.url)).buffer
            : attachment.path ? await fs.readFile(attachment.path) : null;
          await checkFile();
          if (!bytes || !bytes.length || bytes.length > CHAT_MEDIA_MAX_BYTES) throw new Error('ATTACHMENT_UNAVAILABLE');
          if (uploadOptions?.onPartialUploaded || uploadOptions?.onContentHash) {
            const contentSha256 = createHash('sha256').update(bytes).digest('hex');
            contentHashes.set(index, contentSha256);
            uploadOptions.onContentHash?.(index, attachment, contentSha256);
          }
          const key = createHash('sha256').update(source).update(attachment.id).update(bytes).digest('hex');
          const isReplyMp4 = attachment.sourceUrl && attachment.readBytes
            && path.extname(attachment.name).toLowerCase() === '.mp4' && sniffMediaMime(bytes) === 'video/mp4';
          const metadata = { name: attachment.name, type: isReplyMp4 ? 'video/mp4' : attachment.mimeType, size: bytes.length };
          let upload: { id: string; uploadUrl: string };
          let replacedExpired = false;
          const prepare = async (operationId: string): Promise<typeof upload> => {
            try {
              return await api(`/conversations/${roomId}/media`, 'POST', { operationId, ...metadata }, actorId);
            } catch (error) {
              if (replacedExpired || !(error instanceof Error) || error.message !== 'UPLOAD_EXPIRED') throw error;
              await checkFile();
              replacedExpired = true;
              return api(`/conversations/${roomId}/media`, 'POST', { operationId: `${operationId}:${randomUUID()}`, ...metadata }, actorId);
            }
          };
          stage = 'prepare';
          try {
            upload = await prepare(`media:${key}`);
          } catch (error) {
            const conflict = error instanceof Error && error.message === 'OPERATION_CONFLICT'
              && (error as { status?: unknown }).status === 409;
            if (!conflict) throw error;
            await checkFile();
            const retryId = `media:${createHash('sha256')
              .update(JSON.stringify(['prepare-v2', endpoint, roomId, actorId, source, attachment.id, metadata]))
              .update(bytes).digest('hex')}`;
            upload = await prepare(retryId);
          }
          await checkFile();
          stage = 'upload';
          const response = await ports.fetch(signedUrl(upload.uploadUrl), { method: 'PUT', redirect: 'error',
            headers: { 'Content-Type': metadata.type }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(60000) });
          if (!response.ok) throw Object.assign(new Error('MEDIA_UPLOAD_FAILED'), { status: response.status,
            ...(response.status === 429 || response.status === 503 ? { retryAt: retryAfterDeadline(response) } : {}) });
          await checkFile();
          stage = 'complete';
          await api(`/conversations/${roomId}/media/${upload.id}/complete`, 'POST', { operationId: `seal:${upload.id}` }, actorId);
          check(); attachment.assertCurrent?.();
          if (attachment.mimeType.startsWith('image/') && ports.supportedMime(attachment.mimeType)) {
            try {
              assertCacheCurrent();
              await ports.persistentImageCache(endpoint, roomId, upload.id, () => { check(); assertCacheCurrent(); })
                ?.put(bytes, attachment.mimeType);
            } catch { log?.warn('Chat image cache write failed', { stage: 'retain' }); }
            check(); attachment.assertCurrent?.();
          }
          return { type: 'media', mediaId: upload.id, caption: metadata.name };
        } catch (error) {
          if (onFileOmitted && isPermanentAttachmentUploadError(error)) {
            await checkFile();
            log?.warn('Chat media attachment omitted', { stage, groupId: roomId,
              trace: createHash('sha256').update(source).digest('hex').slice(0, 16), durationMs: Date.now() - started, ...chatErrorDiagnostic(error) });
            onFileOmitted();
            return null;
          }
          log?.warn('Chat media upload failed', { stage, groupId: roomId,
            trace: createHash('sha256').update(source).digest('hex').slice(0, 16), durationMs: Date.now() - started, ...chatErrorDiagnostic(error) });
          throw error;
        }
      }
    },
    async download(roomId: string, mediaId: string, downloadOptions?: { forceRetry?: boolean; assertWritable?(): void }): Promise<BotGroupAttachment> {
      check();
      const permanentKey = `${roomId}\n${mediaId}`;
      if (downloadOptions?.forceRetry) {
        permanentFailures.delete(permanentKey);
      } else {
        const remembered = permanentFailures.get(permanentKey);
        if (remembered) throw remembered;
      }
      const started = Date.now();
      let stage: 'metadata' | 'size' | 'download' | 'cache' | 'write' = 'metadata';
      let mediaSize: number | undefined;
      let mediaType: string | undefined;
      const noteFailure = (error: unknown) => {
        const permanent = isPermanentMediaDownloadFailure(error);
        if (permanent) {
          permanentFailures.delete(permanentKey);
          permanentFailures.set(permanentKey, error as Error);
          if (permanentFailures.size > MAX_PERMANENT_FAILURES) {
            const oldest = permanentFailures.keys().next().value;
            if (oldest !== undefined) permanentFailures.delete(oldest);
          }
        }
        if (!(error instanceof Error && (error.message === 'OWNER_CHANGED' || error.message === 'FILE_PEER_CANCELLED'))) {
          log?.warn('Chat media download failed', {
            stage,
            groupId: roomId,
            mediaId,
            ...(mediaSize !== undefined ? { size: mediaSize } : {}),
            ...(mediaType !== undefined ? { mimeType: mediaType } : {}),
            permanent,
            durationMs: Date.now() - started,
            ...chatErrorDiagnostic(error),
          });
        }
      };
      const generation = ports.cacheGeneration();
      const assertCacheCurrent = ports.captureCacheValidity();
      let media: { name: string; type: string; size: string | number; url: string };
      try {
        media = await api<{ name: string; type: string; size: string | number; url: string }>(`/conversations/${roomId}/media/${mediaId}`);
      } catch (error) {
        noteFailure(error);
        throw error;
      }
      check();
      mediaType = safeMimeType(media.type);
      const parsedSize = Number(media.size);
      if (Number.isFinite(parsedSize) && parsedSize >= 0) mediaSize = parsedSize;
      const isImage = media.type.startsWith('image/') && ports.supportedMime(media.type);
      const foreground = downloadOptions?.assertWritable;
      const checkDownload = () => { check(); foreground?.(); if (isImage) assertCacheCurrent(); };
      checkDownload();
      const persistent = isImage && !foreground ? ports.persistentImageCache(endpoint, roomId, mediaId, checkDownload) : null;
      const key = JSON.stringify([roomId, mediaId, isImage ? generation : null]);
      const load = async (): Promise<BotGroupAttachment> => {
        stage = 'size';
        const size = Number(media.size);
        if (!Number.isSafeInteger(size) || size <= 0 || size > CHAT_MEDIA_MAX_BYTES) {
          throw Object.assign(new Error('INVALID_MEDIA_SIZE'), { permanent: true });
        }
        if (foreground) {
          const file = ports.findForegroundFile?.(roomId, mediaId, size);
          if (file) return file;
        }
        const base = { id: mediaId, name: media.name, mimeType: media.type, size };
        if (isImage) {
          const hit = await persistent?.get(size);
          checkDownload();
          if (hit && hit.bytes.length === size)
            return { ...base, mimeType: hit.mimeType, category: 'image' as const, url: hit.url, path: null };
        }
        stage = 'download';
        const downloadBytes = async (): Promise<Buffer> => {
          const response = await ports.fetch(signedUrl(media.url), { redirect: 'error', signal: AbortSignal.timeout(60000) });
          if (!response.ok || !response.body) throw Object.assign(new Error('MEDIA_DOWNLOAD_FAILED'), response.ok ? {} : { status: response.status });
          const chunks: Uint8Array[] = []; let received = 0;
          const reader = response.body.getReader();
          try {
            for (;;) {
              const next = await reader.read(); checkDownload();
              if (next.done) break;
              received += next.value.byteLength;
              if (received > size) throw Object.assign(new Error('INVALID_MEDIA_SIZE'), { permanent: true });
              chunks.push(next.value);
            }
          } finally { await reader.cancel(); }
          if (received !== size) {
            const contentLengthHeader = response.headers?.get?.('content-length');
            const contentLength = contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader.trim() !== ''
              ? Number(contentLengthHeader) : NaN;
            const permanent = Number.isSafeInteger(contentLength) && contentLength === received;
            throw Object.assign(new Error('INVALID_MEDIA_SIZE'), { permanent });
          }
          return Buffer.concat(chunks);
        };
        let buffer: Buffer;
        try {
          buffer = await downloadBytes();
        } catch (error) {
          checkDownload();
          if (!ports.isTransientGetTransportReset(error)) throw error;
          buffer = await downloadBytes();
        }
        checkDownload();
        if (foreground && ports.persistForegroundFile) {
          const verified = isImage && sniffMediaMime(buffer, media.type);
          if (isImage && (typeof verified !== 'string' || !verified.startsWith('image/'))) throw new Error('INVALID_MEDIA_IMAGE');
          const mimeType = verified || mediaType || 'application/octet-stream';
          const name = foregroundAttachmentName(media.name);
          return ports.persistForegroundFile(roomId, mediaId, name, mimeType, buffer, checkDownload);
        }
        if (isImage) {
          stage = 'cache';
          const stored = await persistent?.put(buffer, media.type);
          checkDownload();
          if (!stored) throw Object.assign(new Error('INVALID_MEDIA_IMAGE'), { permanent: Boolean(persistent) });
          return { ...base, mimeType: stored.mimeType, category: 'image' as const, url: stored.url, path: null };
        }
        stage = 'write';
        const dir = path.join(botGroupAttachmentsPath(ownerScopedUserDataPath(), roomId), mediaId);
        await fs.mkdir(dir, { recursive: true }); check();
        const file = path.join(dir, safeAttachmentFileName(media.name));
        await fs.writeFile(file, buffer); check();
        return { ...base, category: 'file' as const, url: null, path: file };
      };
      if (foreground) {
        try { return await load(); }
        catch (error) { noteFailure(error); throw error; }
      }
      if (!cache.has(key)) cache.set(key, load().then(value => {
        if (isImage) cache.delete(key);
        return value;
      }, error => {
        cache.delete(key);
        noteFailure(error);
        throw error;
      }));
      const result = await cache.get(key)!;
      checkDownload();
      return result;
    },
  };
}
