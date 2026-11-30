import { createMediaFetch } from '../../desktop/src/main/device-link/mediaFetch.js';
import { createImageCacheStore } from '../../desktop/src/main/imageCacheStore.js';
import { getUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { activeOwnerScopeKey } from '../../desktop/src/main/appSessionState.js';
import { hostBlobStore } from './media-store.js';
import type { HostMediaTransfer } from './media-transfer.js';

const images = createImageCacheStore(getUserDataDir);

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
    cindyMediaBlobStore: hostBlobStore,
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
