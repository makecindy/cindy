import type { DeviceFileResult } from '@cindy/device-link';
import { getActiveAppSession } from '../appSessionState';
import { getRemoteFileCacheRoot, scheduleVideoCacheTrim } from '../file-browser/remote-file-cache';
import { createVideoRangeCache, videoCacheKey } from './remoteVideoCacheCore';
import { captureFilePeerScope } from './filePeerScope';
import { remoteFileVersionCache } from './remoteFileVersionCache';

export { stageVideoFile } from './partialDownloadCore';

export function playbackIdentity(device: string, url: string, media: DeviceFileResult, anyType = false) {
  if (!anyType && !media.mimeType.startsWith('video/')) return;
  const session = getActiveAppSession();
  if (!session.dataOwnerId) return;
  return videoCacheKey(JSON.stringify([session.mode, session.dataOwnerId]), device, url, media, anyType);
}

export const downloadCache = (device: string, url: string, media: DeviceFileResult) =>
  playbackCache(device, url, media, true);

export function playbackCache(device: string, url: string, media: DeviceFileResult, anyType = false) {
  const key = playbackIdentity(device, url, media, anyType);
  if (!key) return;
  const current = captureFilePeerScope(device);
  return createVideoRangeCache(getRemoteFileCacheRoot(), key, media.size, () => {
    if (!current()) throw new Error('FILE_PEER_CANCELLED');
  }, scheduleVideoCacheTrim, remoteFileVersionCache(device, url, media));
}
