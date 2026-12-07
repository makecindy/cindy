import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { parseAttachmentOssRef, parsePeerAttachmentRef } from '@cindy/device-link';
import { blobUrl, extForMime } from '../cindy-media/blobStore.desktop';
import { integrationCacheGet, integrationCachePut } from '../cindy-media/integrationCache';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';

import { createPersistentImageCache } from './persistentImageCacheCore.js';
export { REMOTE_MEDIA_INTEGRATION } from './persistentImageCacheCore.js';
let cacheGeneration = 0;
let activeCleanups = 0;
export function invalidateRemoteMediaPersistentWrites(): void {
  cacheGeneration++;
}
/** Keep reads/writes fenced until every overlapping cleanup has finished. */
export function beginRemoteMediaCacheCleanup(): () => void {
  activeCleanups++;
  invalidateRemoteMediaPersistentWrites();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    activeCleanups--;
    invalidateRemoteMediaPersistentWrites();
  };
}
export function remoteMediaCacheGeneration(): number {
  return cacheGeneration;
}

export function captureRemoteMediaOwner(): () => void {
  const owner = captureDataOwnerBroadcastScope();
  return () => {
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throw new Error('FILE_PEER_CANCELLED');
  };
}

export function captureRemoteMediaCacheValidity(): () => void {
  const assertOwner = captureRemoteMediaOwner();
  const generation = cacheGeneration;
  return () => {
    assertOwner();
    if (activeCleanups > 0 || generation !== cacheGeneration) throw new Error('REMOTE_MEDIA_CACHE_CLEARED');
  };
}

/** Managed attachment identities are immutable. File-system URLs must be revalidated. */
export function isImmutableRemoteMedia(url: string): boolean {
  return (
    /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-z0-9]+$/.test(url) ||
    /^xdt-image:\/\/[^/?#]+\/[^/?#]+$/.test(url)
  );
}

/** Seed the existing device/account cache with the actual upload, including compressed
 * images. Capture validity before uploading; account switches and cache clearing win. */
export function createSentImageRetainer(device: string) {
  const assertCurrent = captureRemoteMediaCacheValidity();
  return async (source: string | Buffer, ref: string): Promise<void> => {
    assertCurrent();
    const metadata = parseAttachmentOssRef(ref) ?? parsePeerAttachmentRef(ref);
    // Same bound as the remote protocol's buffered image path. Never read a large
    // non-image attachment into memory just to keep a preview.
    if (!metadata?.mimeType?.startsWith('image/') || !metadata.sha256 || !metadata.size
      || metadata.size > 64 * 1024 * 1024) return;
    let bytes: Buffer;
    if (typeof source === 'string') {
      const file = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size !== metadata.size) return;
        bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) return;
          offset += bytesRead;
        }
      } finally { await file.close(); }
    } else bytes = source;
    assertCurrent();
    if (bytes.length !== metadata.size || createHash('sha256').update(bytes).digest('hex') !== metadata.sha256) return;
    const mimeType = sniffMediaMime(bytes, metadata.mimeType);
    const ext = mimeType && extForMime(mimeType);
    if (!mimeType?.startsWith('image/') || !ext) return;
    await remoteMediaPersistentCache(device, blobUrl(metadata.sha256, ext))?.put(bytes, mimeType);
  };
}

/** Only an index adapter: bytes and references belong to the existing media warehouse.
 * No age/size eviction here. The owner explicitly clears these reusable copies in Storage.
 * Capture the database and owner before downloading so late work cannot enter a new account. */
export function remoteMediaPersistentCache(device: string, url: string) {
  if (!isImmutableRemoteMedia(url)) return null;
  return persistentImageCache([device, url], url.startsWith('cindy-media://')
    ? url.split('/').pop()!.split('.')[0] : undefined);
}

/** Chat Server media IDs are immutable, but their signed download URLs expire.
 * Keep their index separate from device URLs, with the same manual cleanup lifecycle.
 * The caller must authorize the room/media before using a hit. */
export function chatMediaPersistentCache(endpoint: string, roomId: string, mediaId: string, assertValid: () => void) {
  return persistentImageCache(['chat-server', endpoint, roomId, mediaId], undefined, assertValid);
}

const persistentImageCache = createPersistentImageCache({ integrationCacheGet, integrationCachePut }, captureRemoteMediaCacheValidity);
