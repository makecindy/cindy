import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { createMediaFetch } from '../../desktop/src/main/device-link/mediaFetch.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { getBlobInfo } from '../../desktop/src/main/cindy-media/ledger.js';
import { getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.js';
import { activeOwnerScopeKey, getActiveAppSession } from '../../desktop/src/main/appSessionState.js';
import { hostBlobStore } from './media-store.js';
import type { HostMediaTransfer } from './media-transfer.js';

const images = createImageCacheStore(getUserDataDir);

async function resolveOwnedBlob(url: string) {
  const blob = hostBlobStore.resolveSafe(url);
  const owner = getCurrentDbClientSnapshot();
  const scope = activeOwnerScopeKey();
  if (!owner || owner.userId !== getActiveAppSession().dataOwnerId) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  const info = await getBlobInfo(blob.hash, owner.client.drizzle);
  if (owner !== getCurrentDbClientSnapshot() || scope !== activeOwnerScopeKey()) {
    throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  }
  if (info?.mimeType !== blob.mimeType || info.ext !== path.extname(blob.absPath)) {
    throw new Error('Media is not available in this account');
  }
  return blob;
}

async function assertLocalMediaPath(absPath: string): Promise<void> {
  const root = hostBlobStore.getBlobsRoot();
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const relative = path.relative(realRoot, absPath);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;

  // The same ledger applies when a local path names bytes in the shared store.
  const url = 'cindy-media://blobs/' + path.basename(absPath);
  const blob = await resolveOwnedBlob(url);
  const expected = path.join(realRoot, path.relative(root, blob.absPath));
  if (path.relative(expected, absPath) !== '') throw new Error('Media is not available in this account');
}

/**
 * The desktop's media fetch over the Host's own stores: media is content-addressed
 * in the Host media store, so only cindy-media blobs and referenced local files can
 * be served. Caches the Host does not keep (xdt-image/xdt-video) and SSH media are
 * refused instead of guessed.
 */
export function createHostMediaFetch(deps: { uploadLocalFile: HostMediaTransfer['uploadLocalFile'] }) {
  return createMediaFetch({
    imageCacheStore: images,
    videoCacheStore: {
      resolveSafe: () => { throw new Error('xdt-video is not produced on the Host'); },
    },
    resolveBlob: resolveOwnedBlob,
    assertLocalMediaPath,
    materializeSshRemoteMedia: async () => { throw new Error('SSH media requires the remote file service'); },
    getSessionFsSnapshot: async () => null,
    // Shared tasks are M3 on the Host; nothing here captures one.
    assertSharedTaskMedia: async () => { throw new Error('Shared task media is not connected on this Host'); },
    uploadLocalFile: deps.uploadLocalFile,
    ownerScopeKey: activeOwnerScopeKey,
    mediaCacheScope: () => '',
  });
}

export type HostMediaFetch = ReturnType<typeof createHostMediaFetch>;
