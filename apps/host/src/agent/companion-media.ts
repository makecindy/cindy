import { createChatMediaCore } from '../../../desktop/src/main/maker-ipc/chatServerMediaCore.js';
import { isTransientGetTransportReset } from '../../../desktop/src/main/maker-ipc/chatTransportRecovery.js';
import { createPersistentImageCache } from '../../../desktop/src/main/device-link/persistentImageCacheCore.js';
import { createIntegrationCache } from '../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import type { CompanionApi } from '../../../desktop/src/main/companion-cloud/types.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import { hostOutbound } from '../outbound.mjs';

const mediaCache = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });

export function createHostCompanionMedia(api: CompanionApi, current: () => boolean, endpoint: string) {
  const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const persistent = createPersistentImageCache(mediaCache, () => check);
  return createChatMediaCore({
    fetch: (url, init) => { check(); return hostOutbound.outboundFetch(url, init); },
    readMedia: hostBlobStore.readFile,
    supportedMime: hostBlobStore.supportedMime,
    cacheGeneration: () => 0,
    captureCacheValidity: () => check,
    persistentImageCache: (base, room, id, valid) => persistent(['chat-server', base, room, id], undefined, valid),
    isTransientGetTransportReset,
  }, api, current, endpoint);
}
