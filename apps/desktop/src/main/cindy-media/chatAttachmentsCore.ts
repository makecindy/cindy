import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createMediaPublicationLock } from './mediaPublicationLock.js';
import { openMaintenanceDirectory } from '../utils/maintenanceDirectory.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import path from 'node:path';

import type * as blobStore from './blobStore';
import type { createBlobStore } from './blobStore';
import * as ledger from './ledger';
import type { LedgerDb } from './ledger';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current';
import { createLogger } from '../logger';

export interface IngestedChatImage {
  url: string;
  filename: string;
}
export interface ChatAttachmentPorts {
  blobStore: ReturnType<typeof createBlobStore>;
}

export function createChatAttachments(ports: ChatAttachmentPorts) {
  const { blobStore } = ports;


  const log = createLogger('cindy-media/chat');

  const IMAGE_MIME_BY_EXT: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };
  const IMAGE_MIMES = new Set(Object.values(IMAGE_MIME_BY_EXT));

  async function recordedImageMime(buffer: Uint8Array, requestedMime: string, database: LedgerDb): Promise<string> {
    if (!IMAGE_MIMES.has(requestedMime)) return requestedMime;
    const recorded = await ledger.getBlobInfo(createHash('sha256').update(buffer).digest('hex'), database);
    return recorded && IMAGE_MIMES.has(recorded.mimeType) ? recorded.mimeType : requestedMime;
  }

  function captureWrite(db: LedgerDb | undefined, check?: () => void) {
    const snapshot = getCurrentDbClientSnapshot();
    const database = db ?? getDbClient().drizzle;
    return { database, assertCurrent: () => {
      check?.();
      if ((!db || db === snapshot?.client.drizzle) && snapshot !== getCurrentDbClientSnapshot()) throw new Error('Media database changed');
    } };
  }

  async function ingestChatImageBuffer(
    params: { buffer: Uint8Array; mimeType: string; assertStillValid?: () => void },
    db?: LedgerDb,
  ): Promise<IngestedChatImage> {
    const { database, assertCurrent } = captureWrite(db, params.assertStillValid);
    assertCurrent();
    const profile = realpathSync.native(path.resolve(blobStore.getBlobsRoot(), '../..'));
    return createMediaPublicationLock(() => profile).withRootLock(async () => {
      assertCurrent();
      const storedMime = await recordedImageMime(params.buffer, params.mimeType, database);
      assertCurrent();
      const written = await blobStore.writeBlob({ buffer: params.buffer, mimeType: storedMime, assertStillValid: assertCurrent });
      assertCurrent();
      const { hash, ext, mimeType, bytes } = written;
      await ledger.recordBlob({ hash, ext, mimeType, bytes, isCache: false }, database);
      assertCurrent();
      return { url: written.url, filename: hash + ext };
    });
  }

  async function ingestChatImageFromPath(
    params: { sourcePath: string; originalName?: string; readAuthorized?: () => Promise<Buffer>; assertStillValid?: () => void },
    db?: LedgerDb,
  ): Promise<IngestedChatImage> {
    const nameForExt = params.originalName || params.sourcePath;
    const ext = path.extname(nameForExt).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new Error(`chat-attachments: unsupported image extension: ${ext || '(none)'}`);
    }
    const { database, assertCurrent } = captureWrite(db, params.assertStillValid);
    assertCurrent();
    let buffer: Buffer;
    if (params.readAuthorized) buffer = await params.readAuthorized();
    else {
      const source = path.resolve(params.sourcePath);
      const parent = openMaintenanceDirectory(path.dirname(source));
      try {
        const bytes = await readBoundedFileNoFollow(path.join(parent.path, path.basename(source)), 100 * 1024 * 1024,
          { nonBlocking: true, verifyContentStability: true });
        if (!bytes) throw new Error('Invalid image source');
        buffer = bytes;
      } finally { parent.close(); }
    }
    assertCurrent();
    return ingestChatImageBuffer({ buffer, mimeType, assertStillValid: assertCurrent }, database);
  }

  const CINDY_BLOB_URL_RE = /\bcindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+/g;

  function collectCindyMediaUrls(value: unknown): string[] {
    let serialized = '';
    try {
      serialized = JSON.stringify(value) ?? '';
    } catch (err) {
      log.warn('collectCindyMediaUrls: message not serializable, refs will not be committed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
    return [...new Set(serialized.match(CINDY_BLOB_URL_RE) ?? [])];
  }

  function collectCindyMediaHashes(value: unknown): string[] {
    return [...new Set(
      collectCindyMediaUrls(value)
        .map((url) => blobStore.parseBlobUrl(url)?.hash)
        .filter((hash): hash is string => typeof hash === 'string'),
    )];
  }

  function messageMediaOriginKind(role: string): 'user' | 'tool' {
    return role === 'user' || role === 'ask_user' ? 'user' : 'tool';
  }

  function commitMessageMediaRefsSync(
    params: { sessionId: string; role: string; content: unknown; assertStillValid?: () => void },
    handle: Database.Database,
  ): void {
    const originKind = messageMediaOriginKind(params.role);
    for (const url of collectCindyMediaUrls(params.content)) {
      params.assertStillValid?.();
      const blob = blobStore.parseBlobUrl(url);
      if (!blob || !blobStore.hasContainedBlobSync(blob.hash, blob.ext)) {
        throwIpcError('NOT_FOUND', 'Attachment unavailable');
      }
      if (
        !ledger.commitSessionAttachmentBlobSync(
          {
            hash: blob.hash,
            ext: blob.ext,
            sessionId: params.sessionId,
            originKind,
          },
          handle,
        )
      ) {
        throwIpcError('NOT_FOUND', 'Unknown attachment');
      }
    }
  }

  async function commitMessageMediaRefs(
    params: { sessionId: string; role: string; content: unknown },
    db?: LedgerDb,
  ): Promise<{ committed: number; skipped: number; failed: number } | null> {
    const urls = collectCindyMediaUrls(params.content);
    if (urls.length === 0) return null;
    return commitChatImageUrls(
      {
        sessionId: params.sessionId,
        urls,
        originKind: messageMediaOriginKind(params.role),
      },
      db,
    );
  }

  async function commitChatImageUrls(
    params: {
      sessionId: string;
      urls: string[];
      originKind?: 'user' | 'tool';
      assertStillValid?: () => Promise<void>;
    },
    db?: LedgerDb,
  ): Promise<{ committed: number; skipped: number; failed: number }> {
    if (!params.urls.some((url) => blobStore.parseBlobUrl(url))) {
      return { committed: 0, skipped: params.urls.length, failed: 0 };
    }
    const database = db ?? getDbClient().drizzle;
    return ledger.withSessionMediaRefLock(database, params.sessionId, () =>
      commitChatImageUrlsUnlocked(params, database),
    );
  }

  async function commitChatImageUrlsUnlocked(
    params: Parameters<typeof commitChatImageUrls>[0],
    db: LedgerDb,
  ): Promise<{ committed: number; skipped: number; failed: number }> {
    await params.assertStillValid?.();
    let committed = 0;
    let skipped = 0;
    let failed = 0;
    for (const url of params.urls) {
      const parsed = blobStore.parseBlobUrl(url);
      if (!parsed) {
        skipped += 1;
        continue;
      }
      try {
        await ledger.pinBlob(parsed.hash, db);
        if (await ledger.hasRef({ hash: parsed.hash, refKind: 'session-attachment', refId: params.sessionId }, db)) {
          skipped += 1;
          continue;
        }
        await params.assertStillValid?.();
        await ledger.addRef(
          {
            hash: parsed.hash,
            refKind: 'session-attachment',
            refId: params.sessionId,
            originSessionId: params.sessionId,
            originKind: params.originKind ?? 'user',
          },
          db,
        );
        committed += 1;
      } catch (err) {
        failed += 1;
        log.warn('commitChatImageUrls: ref commit failed for url', {
          sessionId: params.sessionId,
          hash: parsed.hash,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { committed, skipped, failed };
  }
  return { ingestChatImageBuffer, ingestChatImageFromPath, collectCindyMediaUrls, collectCindyMediaHashes, commitMessageMediaRefs, commitMessageMediaRefsSync, commitChatImageUrls };
}
