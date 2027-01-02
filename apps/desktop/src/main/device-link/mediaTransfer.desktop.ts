import { net } from 'electron';
import { requireAppCapability } from '../appCapabilities.js';
import { desktopAgentNetMediaRoute } from './agentNetMediaRouteStore.js';
import {
  deviceLinkApiFetch,
  officialDeviceLinkApiBase,
  officialDeviceLinkApiFetch,
  resolveDeviceLinkApiBase,
} from './deviceLinkApi.desktop.js';
import { STORAGE_CONNECTIONS_PER_HOST } from './mediaStreamCore.js';
import { createMediaTransfer } from './mediaTransfer.js';

export { mimeOf, MAX_MEDIA_BYTES, AttachmentIntegrityError } from './mediaTransfer.js';
export type { UploadResult, DownloadResult } from './mediaTransfer.js';

export const {
  uploadLocalFile, uploadBuffer, downloadToBuffer, openMediaStream,
  downloadToFile, removeRemote, __testing,
} = createMediaTransfer({
  fetch: (url, init) => net.fetch(url, init),
  connectionsPerHost: STORAGE_CONNECTIONS_PER_HOST,
  uploadFetch: (url, init) => globalThis.fetch(url, init),
  deviceLinkApiFetch: (...args) => deviceLinkApiFetch(...args),
  officialDeviceLinkApiFetch: (...args) => officialDeviceLinkApiFetch(...args),
  requireAppCapability: (...args) => requireAppCapability(...args),
  mediaRouteForUpload: (sharedTaskId) =>
    desktopAgentNetMediaRoute(sharedTaskId ? officialDeviceLinkApiBase() : resolveDeviceLinkApiBase()),
});
