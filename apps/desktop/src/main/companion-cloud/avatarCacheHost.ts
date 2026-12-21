import { getUserDataDir } from '../userDataPath.js';

import { BOT_AVATAR_MAX_BYTES } from '../../shared/botAvatarValue.js';
import { rewriteToRemoteMediaOrigin } from '../../shared/remoteMediaUrl.js';
import { getBlobsRoot, resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { getActiveAppSession, onAppSessionInvalidated } from '../appSessionState.js';
import { integrationCacheGet, integrationCachePut } from '../cindy-media/integrationCache.js';
import { captureFilePeerScope } from '../device-link/filePeerScope.js';
import { captureRemoteMediaCacheValidity, remoteMediaCacheGeneration } from '../device-link/remoteMediaPersistentCache.js';
import { fetchRemoteMediaImageBytes } from '../device-link/remoteMediaProtocol.js';
import { getDbClient } from '../localDb/client/current.js';
import { fetchPublicImageBytes } from '../im/publicImageFetch.js';
import { createAvatarCacheHost } from './avatarCacheHostCore.js';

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

export const companionAvatarCache = createAvatarCacheHost({
  cache: { integrationCacheGet, integrationCachePut }, getBlobsRoot: () => getBlobsRoot(), resolveSafe,
  capture(device, access) {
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
      db, profile: getUserDataDir(), assertDeliveryCurrent: assertCurrent, assertWritable: assertCurrent,
    };
  },
  fetchFromDevice: (id, url, check) => fetchRemoteMediaImageBytes(rewriteToRemoteMediaOrigin(url, { kind: 'device', deviceId: id }), check),
  fetchPublic: url => fetchPublicImageBytes(url, BOT_AVATAR_MAX_BYTES, undefined, { timeoutMs: AVATAR_FETCH_TIMEOUT_MS }),
});
