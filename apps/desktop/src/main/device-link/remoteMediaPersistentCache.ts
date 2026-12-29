import { remoteMediaTraffic } from './remoteMediaDrainCore.js';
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
export const invalidateRemoteMediaPersistentWrites = remoteMediaTraffic.invalidate;
export const beginRemoteMediaCacheCleanup = remoteMediaTraffic.pause;
export const remoteMediaCacheGeneration = remoteMediaTraffic.generation;

export function captureRemoteMediaOwner(): () => void {
  const owner = captureDataOwnerBroadcastScope();
  return () => {
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throw new Error('FILE_PEER_CANCELLED');
  };
}

export function captureRemoteMediaCacheValidity(): () => void {
  const assertOwner = captureRemoteMediaOwner();
  const current = remoteMediaTraffic.capture();
  return () => {
    assertOwner();
    current();
  };
}

export function isImmutableRemoteMedia(url: string): boolean {
  return (
    /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.[a-z0-9]+$/.test(url) ||
    /^xdt-image:\/\/[^/?#]+\/[^/?#]+$/.test(url)
  );
}

export function createSentImageRetainer(device: string) {
  const assertCurrent = captureRemoteMediaCacheValidity();
  return async (source: string | Buffer, ref: string): Promise<void> => {
    assertCurrent();
    const metadata = parseAttachmentOssRef(ref) ?? parsePeerAttachmentRef(ref);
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

export function remoteMediaPersistentCache(device: string, url: string, guard?: () => void) {
  if (!isImmutableRemoteMedia(url)) return null;
  return persistentImageCache([device, url], url.startsWith('cindy-media://')
    ? url.split('/').pop()!.split('.')[0] : undefined, guard);
}

export function remoteMediaPreviewPersistentCache(
  device: string,
  url: string,
  preview: { maxWidth: number; format: 'webp' },
  guard?: () => void,
) {
  if (!isImmutableRemoteMedia(url)) return null;
  return persistentImageCache(
    ['preview', preview.format, String(preview.maxWidth), device, url],
    undefined,
    guard,
  );
}

export function chatMediaPersistentCache(endpoint: string, roomId: string, mediaId: string, assertValid: () => void) {
  return persistentImageCache(['chat-server', endpoint, roomId, mediaId], undefined, assertValid);
}

const persistentImageCache = createPersistentImageCache({ integrationCacheGet, integrationCachePut }, captureRemoteMediaCacheValidity);
