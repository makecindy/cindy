import * as blobStore from '../cindy-media/blobStore.desktop.js';
import { loadVideoCover } from '../cindy-media/videoCover.desktop.js';
import { materializeSshRemoteMedia } from '../file-browser/ssh-media.js';
import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as videoCacheStore from '../videoCacheStore.js';
import { createMediaFetch } from './mediaFetch.js';
import { removeRemote, uploadLocalFile } from './mediaTransfer.desktop.js';
import * as access from './remoteControlAccess.js';
import { assertSharedTaskMedia } from './sharedTaskMediaAccess.js';

export const { resolveAuthorizedMedia, fetchLocalMediaToOss, __testing } = createMediaFetch({
  resolveImage: url => imageCacheStore.resolveSafe(url),
  resolveVideo: url => videoCacheStore.resolveSafe(url),
  resolveBlob: url => blobStore.resolveSafe(url),
  loadVideoCover,
  assertLocalMediaPath: async () => {},
  assertSharedTaskMedia: (url, capture) => assertSharedTaskMedia(url, capture, blobStore.parseBlobUrl),
  materializeSshRemoteMedia: (origin, url, limits) => materializeSshRemoteMedia(origin, url, undefined, limits),
  uploadLocalFile, removeRemote, access,
});
