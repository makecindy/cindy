import fs from 'node:fs/promises';
import path from 'node:path';

import type * as blobStore from './blobStore';
import type { createBlobStore } from './blobStore';
import * as ledger from './ledger';
import type { LedgerDb } from './ledger';
import { getDbClient } from '../localDb/client/current';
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

  async function ingestChatImageBuffer(
    params: { buffer: Uint8Array; mimeType: string; assertStillValid?: () => void },
    db?: LedgerDb,
  ): Promise<IngestedChatImage> {
    if (!db) getDbClient();
    const written = await blobStore.writeBlob({
      buffer: params.buffer,
      mimeType: params.mimeType,
      assertStillValid: params.assertStillValid,
    });
    params.assertStillValid?.();
    await ledger.recordBlob(
      {
        hash: written.hash,
        ext: written.ext,
        mimeType: written.mimeType,
        bytes: written.bytes,
        isCache: false,
      },
      db,
    );
    return { url: written.url, filename: `${written.hash}${written.ext}` };
  }

  async function ingestChatImageFromPath(
    params: { sourcePath: string; originalName?: string },
    db?: LedgerDb,
  ): Promise<IngestedChatImage> {
    const nameForExt = params.originalName || params.sourcePath;
    const ext = path.extname(nameForExt).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new Error(`chat-attachments: unsupported image extension: ${ext || '(none)'}`);
    }
    const buffer = await fs.readFile(params.sourcePath);
    return ingestChatImageBuffer({ buffer, mimeType }, db);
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
        originKind: params.role === 'user' || params.role === 'ask_user' ? 'user' : 'tool',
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
  return { ingestChatImageBuffer, ingestChatImageFromPath, collectCindyMediaUrls, collectCindyMediaHashes, commitMessageMediaRefs, commitChatImageUrls };
}
