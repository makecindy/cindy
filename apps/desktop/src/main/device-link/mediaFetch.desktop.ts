import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as videoCacheStore from '../videoCacheStore.js';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.desktop.js';
import { materializeSshRemoteMedia } from '../file-browser/ssh-media.js';
import { getSessionFsSnapshot } from '../localDb/ipc/sessions.js';
import { uploadLocalFile } from './mediaTransfer.desktop.js';
import { assertSharedTaskMedia } from './sharedTaskMediaAccess.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { agentNetMediaCacheScope } from './agentNetMediaRouting.js';
import { createMediaFetch } from './mediaFetch.js';

export type { MediaFetch, MediaFetchResult, ChatThumbnailRenderer } from './mediaFetch.js';

/** The desktop's media fetch: its caches, SSH materializer, session snapshots and relay client. */
export const { resolveAuthorizedMedia, fetchLocalMediaToOss, __testing } = createMediaFetch({
  imageCacheStore,
  videoCacheStore,
  resolveBlob: cindyMediaBlobStore.resolveSafe,
  materializeSshRemoteMedia,
  getSessionFsSnapshot,
  assertSharedTaskMedia,
  uploadLocalFile,
  ownerScopeKey: activeOwnerScopeKey,
  mediaCacheScope: agentNetMediaCacheScope,
});
