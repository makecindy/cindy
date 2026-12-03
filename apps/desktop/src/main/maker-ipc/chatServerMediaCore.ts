import { chatErrorDiagnostic, chatRetryDeadline, rememberUploadRetryDeadline } from './chatServerErrors.js';
import { ReplyFileUnavailable } from './chatServerReplyAttachments.js';
import { retryAfterDeadline } from '@cindy/auth-client';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { botGroupAttachmentsPath } from './botGroupWorkDir.js';
import { safeAttachmentFileName } from './chatAttachmentName.js';
import type { BotGroupAttachment } from '../../shared/botGroupChat.js';
import type { ChatApi, ChatContentBlock } from './chatServerMigration.js';

/** Internal-only readers: never serialized in group messages or IPC. */
export type ChatUploadAttachment = BotGroupAttachment & {
  /** Offset in the file-rewritten Markdown, before image materialization. Never sent over the wire. */
  sourceOffset?: number;
  /** Canonical local image/file sources, used only to reconcile the two reply passes. */
  sourcePaths?: string[];
  /** Original Markdown target, for shared reference definitions; never serialized. */
  sourceUrl?: string;
  readBytes?: () => Promise<Buffer>;
  assertCurrent?: () => void;
  omitIfUnavailable?: boolean;
};

const MAX_SIZE = 100 * 1024 * 1024;
/** Files of one send uploaded at once; each holds its bytes in memory until sealed. */
const UPLOAD_CONCURRENCY = 3;
/** The server's limit for one companion store value in the bucket. */
const COMPANION_BLOB_MAX_BYTES = 100 * 1024 * 1024;

export interface ChatMediaPorts {
  fetch(input: string, init?: RequestInit): Promise<Response>;
  readMedia(url: string): Promise<{ buffer: Buffer }>;
  supportedMime(mimeType: string): boolean;
  cacheGeneration(): number;
  captureCacheValidity(): () => void;
  isTransientGetTransportReset(error: unknown): boolean;
  persistentImageCache(endpoint: string, roomId: string, mediaId: string, check: () => void): {
    get(size: number): Promise<{ bytes: Buffer; mimeType: string; url: string } | null>;
    put(bytes: Buffer, mimeType: string): Promise<{ mimeType: string; url: string } | null | undefined>;
  } | null;
}

export function createChatMediaCore(ports: ChatMediaPorts, api: ChatApi, current: () => boolean, endpoint: string, log?: { warn(message: string, meta?: Record<string, unknown>): void }, options: { allowLoopback?: boolean } = {}) {
  // Images keep only in-flight transfers here; ordinary files retain service-local reuse.
  const cache = new Map<string, Promise<BotGroupAttachment>>();
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const signedUrl = (value: string) => {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && !(options.allowLoopback && url.origin === 'http://127.0.0.1:3018')) || url.username || url.password) throw new Error('INVALID_MEDIA_URL');
    return url.href;
  };
  return {
    get cacheGeneration() { return ports.cacheGeneration(); },
    /** Signed private-bucket transfers of the companion store, under the same URL rules as room files. */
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
        // Read no more than announced, like room files below.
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
    /**
     * Uploads a send's files a few at a time (prepare → PUT → complete each), keeping the
     * blocks in the files' order. Every file settles before a failure is reported, so no
     * upload keeps running after the send has given up; the first failure in order wins.
     */
    async upload(roomId: string, source: string, attachments: ChatUploadAttachment[], actorId: string, assertCurrent?: () => void | Promise<void>, onFileOmitted?: () => void): Promise<ChatContentBlock[]> {
      const assertCacheCurrent = ports.captureCacheValidity();
      const checkUpload = async () => { check(); await assertCurrent?.(); check(); };
      const results: Array<PromiseSettledResult<ChatContentBlock | null>> = new Array(attachments.length);
      let next = 0;
      const worker = async () => {
        while (next < attachments.length) {
          const index = next++;
          results[index] = await uploadOne(attachments[index]!).then(
            value => ({ status: 'fulfilled' as const, value }), reason => ({ status: 'rejected' as const, reason }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, attachments.length) }, worker));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) {
        // Keep the first error's classification while honoring every upload's deadline.
        if (failed.reason instanceof Error) {
          let deadline = 0;
          for (const result of results) {
            if (result.status === 'rejected') deadline = Math.max(deadline, chatRetryDeadline(result.reason));
          }
          if (deadline) rememberUploadRetryDeadline(failed.reason, deadline);
        }
        throw failed.reason;
      }
      return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);

      async function uploadOne(attachment: ChatUploadAttachment): Promise<ChatContentBlock | null> {
        let stage = 'read';
        const started = Date.now();
        const checkFile = async () => { await checkUpload(); attachment.assertCurrent?.(); };
        try {
          await checkFile();
          if (attachment.size > MAX_SIZE) throw new Error('ATTACHMENT_TOO_LARGE');
          if (attachment.path && !attachment.readBytes) {
            const stat = await fs.stat(attachment.path); await checkFile();
            if (!stat.isFile() || stat.size > MAX_SIZE) throw new Error('ATTACHMENT_TOO_LARGE');
          }
          const bytes = attachment.readBytes ? await attachment.readBytes() : attachment.url?.startsWith('cindy-media://') ? (await ports.readMedia(attachment.url)).buffer
            : attachment.path ? await fs.readFile(attachment.path) : null;
          await checkFile();
          if (!bytes || !bytes.length || bytes.length > MAX_SIZE) throw new Error('ATTACHMENT_UNAVAILABLE');
          const key = createHash('sha256').update(source).update(attachment.id).update(bytes).digest('hex');
          const isReplyMp4 = attachment.sourceUrl && attachment.readBytes
            && path.extname(attachment.name).toLowerCase() === '.mp4' && sniffMediaMime(bytes) === 'video/mp4';
          const metadata = { name: attachment.name, type: isReplyMp4 ? 'video/mp4' : attachment.mimeType, size: bytes.length };
          // Try the old key first: successful uploads (including lost ACKs) keep their receipt.
          let upload: { id: string; uploadUrl: string };
          let replacedExpired = false;
          const prepare = async (operationId: string): Promise<typeof upload> => {
            try {
              return await api(`/conversations/${roomId}/media`, 'POST', { operationId, ...metadata }, actorId, { assertCurrent: checkFile });
            } catch (error) {
              if (replacedExpired || !(error instanceof Error) || error.message !== 'UPLOAD_EXPIRED') throw error;
              await checkFile();
              // Preserve the existing replacement of an abandoned upload, including a
              // recovery receipt that expired. At most one expiry replacement per call.
              replacedExpired = true;
              return api(`/conversations/${roomId}/media`, 'POST', { operationId: `${operationId}:${randomUUID()}`, ...metadata }, actorId, { assertCurrent: checkFile });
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
            // A definitive conflict can be a legacy key shared by different filenames/types.
            // One fully scoped, deterministic recovery key survives retries/restarts without
            // allocating a new upload each time. Do not rotate it again on another conflict.
            // Including expiry replacement above, prepare makes at most three requests.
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
          await api(`/conversations/${roomId}/media/${upload.id}/complete`, 'POST', { operationId: `seal:${upload.id}` }, actorId, { assertCurrent: checkFile });
          await checkFile();
          if (attachment.mimeType.startsWith('image/') && ports.supportedMime(attachment.mimeType)) {
            // Keep the bytes actually uploaded, not a later re-read of a mutable source.
            // Cache failure must not turn an already sealed upload into a failed send.
            try {
              assertCacheCurrent();
              await ports.persistentImageCache(endpoint, roomId, upload.id, () => { check(); assertCacheCurrent(); })
                ?.put(bytes, attachment.mimeType);
            } catch { log?.warn('Chat image cache write failed', { stage: 'retain' }); }
            await checkFile();
          }
          return { type: 'media', mediaId: upload.id, caption: metadata.name };
        } catch (error) {
          if (stage === 'read' && attachment.omitIfUnavailable && onFileOmitted && error instanceof ReplyFileUnavailable) {
            await checkFile();
            onFileOmitted();
            return null;
          }
          log?.warn('Chat media upload failed', { stage, groupId: roomId,
            trace: createHash('sha256').update(source).digest('hex').slice(0, 16), durationMs: Date.now() - started, ...chatErrorDiagnostic(error) });
          throw error;
        }
      }
    },
    async download(roomId: string, mediaId: string): Promise<BotGroupAttachment> {
      check();
      const generation = ports.cacheGeneration();
      const assertCacheCurrent = ports.captureCacheValidity();
      // Authorization is checked for each projection, even when bytes are cached.
      const media = await api<{ name: string; type: string; size: string | number; url: string }>(`/conversations/${roomId}/media/${mediaId}`);
      check();
      const isImage = media.type.startsWith('image/') && ports.supportedMime(media.type);
      const checkDownload = () => { check(); if (isImage) assertCacheCurrent(); };
      checkDownload();
      const persistent = isImage ? ports.persistentImageCache(endpoint, roomId, mediaId, checkDownload) : null;
      const key = JSON.stringify([roomId, mediaId, isImage ? generation : null]);
      if (!cache.has(key)) cache.set(key, (async () => {
        const size = Number(media.size);
        if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_SIZE) throw new Error('INVALID_MEDIA_SIZE');
        const root = ownerScopedUserDataPath();
        const base = { id: mediaId, name: media.name, mimeType: media.type, size };
        if (isImage) {
          const hit = await persistent?.get(size);
          checkDownload();
          if (hit && hit.bytes.length === size)
            return { ...base, mimeType: hit.mimeType, category: 'image' as const, url: hit.url, path: null };
        }
        const downloadBytes = async (): Promise<Buffer> => {
          const response = await ports.fetch(signedUrl(media.url), { redirect: 'error', signal: AbortSignal.timeout(60000) });
          // The status tells a file that is gone (4xx: never comes) from a failing server (retried).
          if (!response.ok || !response.body) throw Object.assign(new Error('MEDIA_DOWNLOAD_FAILED'), response.ok ? {} : { status: response.status });
          const chunks: Uint8Array[] = []; let received = 0;
          const reader = response.body.getReader();
          try {
            for (;;) {
              const next = await reader.read(); checkDownload();
              if (next.done) break;
              received += next.value.byteLength;
              if (received > size) throw new Error('INVALID_MEDIA_SIZE');
              chunks.push(next.value);
            }
          } finally { await reader.cancel(); }
          if (received !== size) throw new Error('INVALID_MEDIA_SIZE');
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
        if (isImage) {
          const stored = await persistent?.put(buffer, media.type);
          checkDownload();
          if (!stored) throw new Error('INVALID_MEDIA_IMAGE');
          return { ...base, mimeType: stored.mimeType, category: 'image' as const, url: stored.url, path: null };
        }
        // Non-media files use the existing account/group attachment directory.
        const dir = path.join(botGroupAttachmentsPath(root, roomId), mediaId);
        await fs.mkdir(dir, { recursive: true }); check();
        const file = path.join(dir, safeAttachmentFileName(media.name));
        await fs.writeFile(file, buffer); check();
        return { ...base, category: 'file' as const, url: null, path: file };
      })().then(value => {
        if (isImage) cache.delete(key);
        return value;
      }, error => { cache.delete(key); throw error; }));
      const result = await cache.get(key)!;
      checkDownload();
      return result;
    },
  };
}
