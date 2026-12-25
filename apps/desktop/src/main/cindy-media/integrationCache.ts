import * as blobStore from './blobStore.desktop.js';
import { ingestMedia } from './ingest.js';
import { createIntegrationCache } from './integrationCacheCore.js';

export { integrationCacheKey, normalizeIntegrationMime } from './integrationCacheCore.js';
export type { IntegrationCacheHit, IntegrationCacheWrite } from './integrationCacheCore.js';
export const { integrationCacheGet, integrationCachePut } = createIntegrationCache({
  blobStore,
  ingestMedia: (...args) => ingestMedia(...args),
});
export const supportedMime = blobStore.supportedMime;
