import fs from 'node:fs';
import path from 'node:path';

import { getDefaultImageResizer } from '@cindy/maker-core';

import type * as BlobStore from '../cindy-media/blobStore.desktop.js';
import type { createImageCacheStore } from '../imageCacheStore.js';

export function createGhostAttachmentResolver(
  blobs: Pick<typeof BlobStore, 'getBlobsRoot' | 'parseBlobUrl' | 'resolveHashRef' | 'supportedMime'>,
  images: Pick<ReturnType<typeof createImageCacheStore>, 'resolveSessionImageLenient' | 'getCacheRoot'>,
) {
const { getBlobsRoot, parseBlobUrl, resolveHashRef } = blobs;
const { resolveSessionImageLenient, getCacheRoot } = images;
const RESIZE_CACHE_MIME_BY_EXT: Record<string, string> = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

function resolveCindyMediaBlob(
  input: string,
): { absPath: string; mimeType: string; blobHash: string } | null {
  let hash: string;
  let ext: string;
  const fromUrl = parseBlobUrl(input);
  if (fromUrl) {
    ({ hash, ext } = fromUrl);
  } else {
    if (!path.isAbsolute(input)) return null;
    const abs = path.resolve(input);
    const rel = path.relative(path.resolve(getBlobsRoot()), abs);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    if (parts.length !== 2) return null;
    const dotIdx = parts[1].lastIndexOf('.');
    if (dotIdx <= 0) return null;
    hash = parts[1].slice(0, dotIdx).toLowerCase();
    ext = parts[1].slice(dotIdx).toLowerCase();
  }
  let canonical: { absPath: string; mimeType: string };
  try {
    canonical = resolveHashRef(hash, ext);
  } catch {
    return null;
  }
  if (!fromUrl) {
    const abs = path.resolve(input);
    const eq =
      process.platform === 'win32'
        ? canonical.absPath.toLowerCase() === abs.toLowerCase()
        : canonical.absPath === abs;
    if (!eq) return null;
  }
  if (!fs.existsSync(canonical.absPath)) return null;
  return { absPath: canonical.absPath, mimeType: canonical.mimeType, blobHash: hash };
}

function resolveGhostAttachmentUrl(
  input: string,
): { absPath: string; mimeType: string; blobHash?: string; sourceSessionId?: string } {
  try {
    const resolved = resolveSessionImageLenient(input);
    if (blobs.supportedMime(resolved.mimeType)) return resolved;
    const parts = path.relative(path.resolve(getCacheRoot()), resolved.absPath).split(path.sep);
    if (parts.length === 2 && parts.every(part => part && part !== '..')) {
      try {
        const expected = path.join(fs.realpathSync.native(getCacheRoot()), ...parts);
        if (fs.realpathSync.native(resolved.absPath) === expected) {
          return { ...resolved, sourceSessionId: parts[0] };
        }
      } catch {}
    }
    return resolved;
  } catch (err) {
    if (typeof input === 'string' && !input.includes('\0')) {
      const blob = resolveCindyMediaBlob(input);
      if (blob) return blob;
    }
    if (typeof input === 'string' && !input.includes('\0') && path.isAbsolute(input)) {
      const resizeDir = path.resolve(getDefaultImageResizer().cacheDir);
      const absPath = path.resolve(input);
      const rel = path.relative(resizeDir, absPath);
      if (
        rel !== '' &&
        !rel.startsWith('..') &&
        !path.isAbsolute(rel) &&
        !rel.includes(path.sep) &&
        fs.existsSync(absPath)
      ) {
        const mime = RESIZE_CACHE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
        return { absPath, mimeType: mime ?? 'application/octet-stream' };
      }
    }
    throw err;
  }
}

return resolveGhostAttachmentUrl;
}
