import path from 'node:path';
import * as authManager from '../authManager.js';
import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as videoCacheStore from '../videoCacheStore.js';
import { resolveGatewayConnection } from '../model-access/gatewayConnection.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import * as mediaModels from '../model-access/mediaModels.js';
import * as blobStore from './blobStore.desktop.js';
import { ingestMedia } from './ingest.js';
import { downloadMediaResult } from './mediaDownload.js';
import { mediaDownloadSources } from './mediaDownloadSources.js';
import { fetchVideoTaskContent, isVideoTaskContentRef, videoTaskContentUrl } from './videoTaskContent.js';
import { configureMediaInvocationRuntime } from './invocationServiceCore.js';
import { authorizeLocalMediaPath, verifyContainedRegularFile } from './localPathAccessCore.js';
import { renderSvgPreview } from './svgPreview.desktop.js';

const mediaBilling = () => import('../usage/gatewayMediaBilling.js');

configureMediaInvocationRuntime({
  auth: {
    getAuthState: () => authManager.getAuthState(),
    getActiveAuthRealm: () => authManager.getActiveAuthRealm(),
  },
  resolveGatewayConnection: providerId => resolveGatewayConnection(providerId),
  get ServerApiError() { return ServerApiError; },
  outboundFetch: (...args) => outboundFetch(...args),
  mediaModels: {
    fetchMediaInvocationGuide: (...args) => mediaModels.fetchMediaInvocationGuide(...args),
    getMediaGuide: (...args) => mediaModels.getMediaGuide(...args),
    listAvailableMediaModels: (...args) => mediaModels.listAvailableMediaModels(...args),
    listExecutableMediaModels: (...args) => mediaModels.listExecutableMediaModels(...args),
    get MediaGuideCompatibilityError() { return mediaModels.MediaGuideCompatibilityError; },
    get MediaModelCatalogError() { return mediaModels.MediaModelCatalogError; },
  },
  blobStore: {
    parseBlobUrl: (...args) => blobStore.parseBlobUrl(...args),
    readFile: (...args) => blobStore.readFile(...args),
    resolveSafe: (...args) => blobStore.resolveSafe(...args),
    supportedMime: (...args) => blobStore.supportedMime(...args),
  },
  imageCache: { resolveSafe: url => imageCacheStore.resolveSafe(url) },
  videoCache: { resolveSafe: url => videoCacheStore.resolveSafe(url) },
  localPathAccess: {
    authorize: (input, db) => authorizeLocalMediaPath(input, db),
    resolveImageCache: url => imageCacheStore.resolveSafe(url),
    parseSessionImageUrl: url => imageCacheStore.parseSessionImageUrl(url),
    isReservedImageUrl: url => imageCacheStore.isReservedImageUrl(url),
    verifyContainedFile: (absPath, kind, url) => {
      const rootDir =
        kind === 'blob'
          ? blobStore.getBlobsRoot()
          : kind === 'image-cache'
            ? imageCacheStore.resolveRootForUrl(url)
            : videoCacheStore.getVideosDir();
      const profileDir =
        kind === 'blob'
          ? path.resolve(rootDir, '..', '..')
          : kind === 'image-cache' && !imageCacheStore.isReservedImageUrl(url)
            ? path.resolve(rootDir, '..', '..')
            : path.resolve(rootDir, '..', '..', '..');
      return verifyContainedRegularFile(absPath, rootDir, profileDir);
    },
  },
  ingestMedia: (...args) => ingestMedia(...args),
  renderSvgPreview: absPath => renderSvgPreview(absPath),
  downloadMediaResult: input => downloadMediaResult({ ...input, isTrustedHost: mediaDownloadSources.isTrusted }),
  videoTaskContent: {
    fetchVideoTaskContent: (...args) => fetchVideoTaskContent(...args),
    isVideoTaskContentRef: (...args) => isVideoTaskContentRef(...args),
    videoTaskContentUrl: (...args) => videoTaskContentUrl(...args),
  },
  prepareGatewayMediaBilling: async input => (await mediaBilling()).prepareGatewayMediaBilling(input),
  byokMediaValue: {
    captureTurn: async (db, sessionId) => (await mediaBilling()).captureByokMediaValueTurn(db, sessionId),
    record: async input => (await mediaBilling()).recordByokMediaValue(input),
  },
});

export { callCindyMedia } from './invocationServiceCore.js';
