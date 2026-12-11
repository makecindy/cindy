import { promises as fsp } from 'node:fs';

import { BOT_AVATAR_MAX_BYTES } from '../../shared/botAvatarValue.js';
import { rewriteToRemoteMediaOrigin } from '../../shared/remoteMediaUrl.js';
import { resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { getActiveAppSession, onAppSessionInvalidated } from '../appSessionState.js';
import { integrationCacheGet, integrationCachePut } from '../cindy-media/integrationCache.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { captureFilePeerScope } from '../device-link/filePeerScope.js';
import { captureRemoteMediaCacheValidity, remoteMediaCacheGeneration } from '../device-link/remoteMediaPersistentCache.js';
import { fetchRemoteMediaImageBytes } from '../device-link/remoteMediaProtocol.js';
import { getDbClient } from '../localDb/client/current.js';
import { fetchPublicImageBytes } from '../im/publicImageFetch.js';
import { COMPANION_AVATAR_CACHE, createCompanionAvatarCache } from './avatarCache.js';

const AVATAR_FETCH_TIMEOUT_MS = 15_000;

const peerScopes = new Map<string, { key: number; current(): boolean }>();
let peerGeneration = 0;
let admission = 0;
onAppSessionInvalidated(() => { admission++; peerScopes.clear(); });

function peerScope(id: string) {
  const previous = peerScopes.get(id);
  if (previous?.current()) return previous;
  const scope = { key: ++peerGeneration, current: captureFilePeerScope(id) };
  peerScopes.set(id, scope);
  return scope;
}

export const companionAvatarCache = createCompanionAvatarCache({
  localBlob: async (url) => {
    await fsp.access(resolveSafe(url).absPath);
    return url;
  },
  scope: (device, access) => {
    const generation = admission;
    const session = getActiveAppSession();
    const owner = captureRemoteMediaCacheValidity();
    const peer = device ? peerScope(device) : null;
    const assertCurrent = () => {
      access?.assertCurrent();
      owner();
      if (generation !== admission) throw new Error('AVATAR_OWNER_CHANGED');
      if (peer && !peer.current()) throw new Error('AVATAR_DEVICE_CHANGED');
    };
    const db = getDbClient().drizzle;
    return {
      key: JSON.stringify([session.mode, session.dataOwnerId, session.generation, generation, remoteMediaCacheGeneration(), device, peer?.key, access?.key]),
      assertCurrent,
      fetchFromDevice: (id, url) => fetchRemoteMediaImageBytes(rewriteToRemoteMediaOrigin(url, { kind: 'device', deviceId: id }), assertCurrent),
      get: async (cacheKey) => { assertCurrent(); return (await integrationCacheGet(cacheKey, db, assertCurrent))?.url ?? null; },
      put: async (cacheKey, bytes, mimeType) => {
        assertCurrent();
        return (await integrationCachePut({ cacheKey, integration: COMPANION_AVATAR_CACHE, buffer: bytes, mimeType, assertStillValid: assertCurrent }, db)).url;
      },
    };
  },
  fetchFromDevice: (deviceId, url) => fetchRemoteMediaImageBytes(rewriteToRemoteMediaOrigin(url, { kind: 'device', deviceId })),
  fetchPublic: (url) => fetchPublicImageBytes(url, BOT_AVATAR_MAX_BYTES, undefined, { timeoutMs: AVATAR_FETCH_TIMEOUT_MS }),
  sniff: (bytes) => sniffMediaMime(bytes),
});
