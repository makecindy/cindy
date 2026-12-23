import path from 'node:path';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { FILE_INLINE_MAX_BYTES, type DeviceFileResult } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { sessionCanRead } from '../../../desktop/src/main/cindy-media/ledger.js';
import { sharedTaskMediaId, withSharedTaskMedia } from '../../../desktop/src/main/device-link/sharedTaskMediaContext.js';
import { agentNetMediaCacheScope } from '../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import { readFileVersion } from '../../../desktop/src/main/device-link/fileVersion.js';
import { createSingleFlightMap } from '../../../desktop/src/main/file-browser/exportUploadCacheCore.js';
import { hostBlobStore } from '../media-store.js';

const UPLOAD_CACHE_TTL_MS = 30 * 60 * 1000;
const UPLOAD_CACHE_MAX = 512;

interface UploadCacheEntry {
  ownerScope: string;
  ossKey: string;
  mimeType: string;
  size: number;
  statSize: number;
  statMtimeMs: number;
  uploadedAt: number;
}

export interface HostLocalMediaFetcherPorts {
  resolveBlob?(url: string): { absPath: string; mimeType: string };
  uploadLocalFile?(
    absPath: string,
    opts: {
      assertCurrent?: () => void;
      contentType?: string;
      extHint?: string;
      maxBytes?: number;
    },
  ): Promise<{ key: string; size: number; contentType: string }>;
}

export function createHostLocalMediaFetcher(ports: HostLocalMediaFetcherPorts = {}) {
  const resolveBlob = ports.resolveBlob ?? ((url: string) => hostBlobStore.resolveSafe(url));
  const uploadCache = new Map<string, UploadCacheEntry>();
  const inFlightUploads = createSingleFlightMap<{ key: string; size: number; contentType: string }>();

  const pruneForOwner = (ownerScope: string, now: number) => {
    for (const [key, entry] of uploadCache) {
      if (entry.ownerScope !== ownerScope || now - entry.uploadedAt >= UPLOAD_CACHE_TTL_MS) {
        uploadCache.delete(key);
      }
    }
  };

  const rememberUpload = (key: string, entry: UploadCacheEntry) => {
    uploadCache.delete(key);
    uploadCache.set(key, entry);
    while (uploadCache.size > UPLOAD_CACHE_MAX) {
      const oldest = uploadCache.keys().next().value;
      if (oldest === undefined) break;
      uploadCache.delete(oldest);
    }
  };

  return async function fetchHostLocalMediaToOss(arg: unknown): Promise<DeviceFileResult> {
    const ownerScope = activeOwnerScopeKey();
    const dbSnapshot = getCurrentDbClientSnapshot();
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    const assertCurrent = () => {
      if (
        isAppSessionBoundaryPending()
        || ownerScope !== activeOwnerScopeKey()
        || dbSnapshot !== getCurrentDbClientSnapshot()
      ) {
        throw new Error('DEVICE_LINK_SCOPE_CHANGED');
      }
    };
    const assertAllCurrent = () => {
      if (sharedTask && !sharedTask.isCurrent()) {
        throw new Error('[PERMISSION_DENIED] Shared task access revoked');
      }
      assertCurrent();
    };
    assertAllCurrent();

    const record = arg && typeof arg === 'object'
      ? (arg as {
          url?: unknown;
          skipCache?: unknown;
          prepareOnly?: unknown;
          metadataOnly?: unknown;
          thumbnail?: unknown;
          mediaStart?: unknown;
          fileExport?: unknown;
        })
      : {};
    if (record.fileExport !== undefined) {
      throw new Error('FILE_EXPORT_UNAVAILABLE');
    }
    const url = record.url;
    if (typeof url !== 'string' || !url) {
      throw new Error('media:fetch missing url');
    }
    if (!url.startsWith('cindy-media://')) {
      throw new Error(`Unsupported Host media scheme: ${url.slice(0, 24)}`);
    }

    if (sharedTask) {
      if (!sharedTask.isCurrent() || !sharedTask.authorize('attachment.read')) {
        throw new Error('[PERMISSION_DENIED] Media does not belong to this shared task');
      }
      const parsed = hostBlobStore.parseBlobUrl(url);
      if (!parsed || !(await sessionCanRead(parsed.hash, sharedTask.author.sessionId)) || !sharedTask.isCurrent()) {
        throw new Error('[PERMISSION_DENIED] Media does not belong to this shared task');
      }
      assertAllCurrent();
    }

    const resolved = resolveBlob(url);
    let sourceStat;
    try {
      sourceStat = await stat(resolved.absPath);
      if (!sourceStat.isFile()) {
        throw new Error('[MEDIA_SOURCE_MISSING] Media source is not a file');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
      }
      throw error;
    }
    assertAllCurrent();

    const readCurrentFileIdentity = async () => {
      const file = await open(resolved.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const currentStat = await file.stat();
        if (!currentStat.isFile()) throw new Error('REMOTE_FILE_NOT_REGULAR');
        const identity = await readFileVersion(file, resolved.absPath, currentStat);
        return { size: currentStat.size, version: identity.version };
      } finally {
        await file.close();
      }
    };

    const readVerifiedInline = async (allowMetadataTransfer: boolean): Promise<DeviceFileResult> => {
      assertAllCurrent();
      const file = await open(resolved.absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const before = await file.stat();
        if (!before.isFile()) throw new Error('REMOTE_FILE_NOT_REGULAR');
        const identity = await readFileVersion(file, resolved.absPath, before);
        assertAllCurrent();
        const baseResult: DeviceFileResult = {
          ossKey: '',
          size: before.size,
          version: identity.version,
          mimeType: resolved.mimeType,
        };
        if ((allowMetadataTransfer && record.metadataOnly === true) || before.size > FILE_INLINE_MAX_BYTES) {
          assertAllCurrent();
          if (allowMetadataTransfer) return { ...baseResult, transferRequired: true };
          throw new Error('MEDIA_UPLOAD_UNAVAILABLE');
        }
        const bytes = identity.bytes ?? Buffer.alloc(before.size);
        let offset = identity.bytes ? bytes.length : 0;
        while (offset < bytes.length) {
          const read = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!read.bytesRead) throw new Error('REMOTE_FILE_CHANGED');
          offset += read.bytesRead;
        }
        const after = await file.stat();
        if ((await readFileVersion(file, resolved.absPath, after)).version !== baseResult.version) {
          throw new Error('REMOTE_FILE_CHANGED');
        }
        assertAllCurrent();
        return { ...baseResult, inlineBase64: bytes.toString('base64') };
      } finally {
        await file.close();
      }
    };

    const isSmallInlineImage = resolved.mimeType.startsWith('image/') && sourceStat.size <= FILE_INLINE_MAX_BYTES;

    if (record.prepareOnly === true) {
      return readVerifiedInline(true);
    }

    if (record.thumbnail === true && isSmallInlineImage) {
      return readVerifiedInline(false);
    }

    const mediaScope = sharedTask?.author.sharedTaskId ?? sharedTaskMediaId();
    const transportScope = agentNetMediaCacheScope();
    const cacheKey = `${ownerScope}\0${transportScope ?? ''}\0${mediaScope ?? ''}\0${url}`;
    const now = Date.now();
    pruneForOwner(ownerScope, now);
    const skipCache = record.skipCache === true;
    if (skipCache) {
      uploadCache.delete(cacheKey);
    } else {
      const hit = uploadCache.get(cacheKey);
      if (
        hit
        && hit.ownerScope === ownerScope
        && now - hit.uploadedAt < UPLOAD_CACHE_TTL_MS
        && hit.statSize === sourceStat.size
        && hit.statMtimeMs === sourceStat.mtimeMs
      ) {
        assertAllCurrent();
        return { ossKey: hit.ossKey, mimeType: hit.mimeType, size: hit.size };
      }
    }

    assertAllCurrent();

    const uploadLocalFile = ports.uploadLocalFile;
    if (!uploadLocalFile) {
      if (sourceStat.size <= FILE_INLINE_MAX_BYTES) {
        return readVerifiedInline(false);
      }
      throw new Error('MEDIA_UPLOAD_UNAVAILABLE');
    }

    const beforeUpload = await readCurrentFileIdentity();
    assertAllCurrent();

    const runUpload = () =>
      withSharedTaskMedia(sharedTask?.author.sharedTaskId, () => uploadLocalFile(resolved.absPath, {
        assertCurrent: assertAllCurrent,
        contentType: resolved.mimeType,
        extHint: path.extname(resolved.absPath),
      }));

    let uploaded: { key: string; size: number; contentType: string };
    try {
      uploaded = skipCache
        ? await runUpload()
        : await inFlightUploads.run(
            `${cacheKey}\0${sourceStat.size}\0${sourceStat.mtimeMs}`,
            runUpload,
          );
    } catch (error) {
      assertAllCurrent();
      if (isSmallInlineImage) {
        return readVerifiedInline(false);
      }
      throw error;
    }

    assertAllCurrent();
    const afterUpload = await readCurrentFileIdentity();
    if (afterUpload.version !== beforeUpload.version || afterUpload.size !== beforeUpload.size) {
      throw new Error('REMOTE_FILE_CHANGED');
    }
    assertAllCurrent();

    rememberUpload(cacheKey, {
      ownerScope,
      ossKey: uploaded.key,
      mimeType: uploaded.contentType,
      size: uploaded.size,
      statSize: sourceStat.size,
      statMtimeMs: sourceStat.mtimeMs,
      uploadedAt: Date.now(),
    });
    return { ossKey: uploaded.key, mimeType: uploaded.contentType, size: uploaded.size };
  };
}
