import { app } from 'electron';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { createImageCacheStore } from './imageCacheStore.js';
export type { ImageCacheLifecycle, ImageCacheMeta, SweepDraftImagesResult } from './imageCacheStore.js';
export const { parseSessionImageUrl, isReservedImageUrl, getCacheRoot, getSessionDir, copyFromPath, writeBuffer, writeBufferStable, toSessionImageCacheKey, collectSessionImageUrls, markFilesCommitted, sweepDraftImages, resolveSafe, resolveRootForUrl, resolveSessionImageLenient, readFile, readAsBase64, removeFile, removeSession } = createImageCacheStore(() => resolveBusinessUserDataDir(app.getPath('userData')));
