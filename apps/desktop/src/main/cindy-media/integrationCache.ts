import * as blobStore from './blobStore.desktop';
import { ingestMedia } from './ingest';
import { createIntegrationCache } from './integrationCacheCore.js';

export { integrationCacheKey, normalizeIntegrationMime } from './integrationCacheCore.js';
export type { IntegrationCacheHit, IntegrationCacheWrite } from './integrationCacheCore.js';
export const { integrationCacheGet, integrationCachePut, supportedMime } = createIntegrationCache({ blobStore, ingestMedia });
