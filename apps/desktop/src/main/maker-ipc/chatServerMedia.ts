import { cookielessNetFetch } from '../cookielessNetFetch.js';
import { readFile as readMedia, supportedMime } from '../cindy-media/blobStore.desktop.js';
import { captureRemoteMediaCacheValidity, chatMediaPersistentCache, remoteMediaCacheGeneration } from '../device-link/remoteMediaPersistentCache.js';
import { isTransientGetTransportReset } from './chatServerTransport.js';
import { createChatMediaCore } from './chatServerMediaCore.js';

export type { ChatUploadAttachment } from './chatServerMediaCore.js';

export function createChatMedia(...args: Parameters<typeof createChatMediaCore> extends [unknown, ...infer Args] ? Args : never) {
  return createChatMediaCore({
    fetch: cookielessNetFetch,
    readMedia, supportedMime,
    cacheGeneration: remoteMediaCacheGeneration,
    captureCacheValidity: captureRemoteMediaCacheValidity,
    persistentImageCache: (...args) => chatMediaPersistentCache(...args),
    isTransientGetTransportReset,
  }, ...args);
}
